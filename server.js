// server.js
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs-extra');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*", // Or your frontend's Render URL
    methods: ["GET", "POST"]
  }
});


const DATA_PATH = path.join(__dirname, 'data.json');

// ensure data file
async function ensureData(){
  if (!(await fs.pathExists(DATA_PATH))){
    await fs.writeJson(DATA_PATH, { completedGames: [], leaderboard: {} }, { spaces: 2 });
  }
}
ensureData();

async function readData(){ return fs.readJson(DATA_PATH); }
async function writeData(obj){ await fs.writeJson(DATA_PATH, obj, { spaces: 2 }); }

// Serve static UI
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

// Game constants
const COLS = 7;
const ROWS = 6;
const WIN = 4;

// In-memory active games: gameId -> game state
const games = new Map();

// matchmaking queue (simple single waiting user)
let waiting = null; // { username, socket, enqueueAt, timeoutId }

// utility: create empty board
function createEmptyBoard(){
  const b = [];
  for (let r=0; r<ROWS; r++){
    b.push(new Array(COLS).fill(null));
  }
  return b;
}

// check win
function checkWin(board, playerToken){
  // horizontal, vertical, diagonal checks
  // returns true if playerToken wins
  for (let r=0; r<ROWS; r++){
    for (let c=0; c<COLS; c++){
      if (board[r][c] !== playerToken) continue;
      // directions: right, down, down-right, up-right
      const dirs = [[0,1],[1,0],[1,1],[-1,1]];
      for (const [dr,dc] of dirs){
        let count = 0;
        let rr=r, cc=c;
        for (let k=0;k<WIN;k++){
          if (rr<0||rr>=ROWS||cc<0||cc>=COLS) break;
          if (board[rr][cc]===playerToken) count++;
          rr += dr; cc += dc;
        }
        if (count===WIN) return true;
      }
    }
  }
  return false;
}

// get lowest available row in column, or -1
function getDropRow(board, col){
  for (let r = ROWS-1; r >= 0; r--){
    if (board[r][col] === null) return r;
  }
  return -1;
}

// check draw
function isBoardFull(board){
  for (let c=0;c<COLS;c++) if (getDropRow(board,c) !== -1) return false;
  return true;
}

// apply move
function applyMove(board, col, token){
  const r = getDropRow(board, col);
  if (r === -1) return null;
  board[r][col] = token;
  return r;
}

// bot logic: returns column index
function botChooseColumn(board, botToken, oppToken){
  // 1. If bot can win by playing column c -> play it
  for (let c=0;c<COLS;c++){
    const r = getDropRow(board,c);
    if (r === -1) continue;
    board[r][c] = botToken;
    const wins = checkWin(board, botToken);
    board[r][c] = null;
    if (wins) return c;
  }
  // 2. If opponent can win next turn, block it
  for (let c=0;c<COLS;c++){
    const r = getDropRow(board,c);
    if (r === -1) continue;
    board[r][c] = oppToken;
    const oppWins = checkWin(board, oppToken);
    board[r][c] = null;
    if (oppWins) return c;
  }
  // 3. Prioritize center columns (3 -> 2 and 4 -> 1 and 5 -> 0/6 preference)
  const preference = [3,2,4,1,5,0,6];
  for (const c of preference){
    if (getDropRow(board,c) !== -1) return c;
  }
  // fallback
  return Math.floor(Math.random()*COLS);
}

// create a game object
function createGame(playerA, playerASocket, playerB, playerBSocket, isBot=false){
  const gameId = uuidv4();
  const board = createEmptyBoard();
  const game = {
    id: gameId,
    board,
    players: {
      a: { username: playerA, socketId: playerASocket?.id || null, token: 'R' },
      b: { username: playerB, socketId: playerBSocket?.id || null, token: 'Y', isBot }
    },
    turn: 'a', // 'a' or 'b'
    createdAt: Date.now(),
    status: 'playing', // playing, finished
    winner: null,
    reconnectTimers: {}
  };
  games.set(gameId, game);
  return game;
}

// end game: persist and update leaderboard
async function finalizeGame(game, result){
  // result: { winner: 'a'|'b'|'draw'|'forfeit', reason: string }
  game.status = 'finished';
  game.endedAt = Date.now();
  if (result.winner === 'draw' || result.winner === null){
    game.winner = 'draw';
  } else {
    const winnerKey = result.winner;
    game.winner = game.players[winnerKey].username;
  }
  // persist
  const data = await readData();
  data.completedGames.push({
    id: game.id,
    players: { a: game.players.a.username, b: game.players.b.username },
    winner: game.winner,
    createdAt: game.createdAt,
    endedAt: game.endedAt,
    reason: result.reason
  });
  if (game.winner && game.winner !== 'draw'){
    data.leaderboard[game.winner] = (data.leaderboard[game.winner] || 0) + 1;
  }
  await writeData(data);
  games.delete(game.id);
}

// send game update snapshot over socket to both players
function emitGameUpdate(game){
  const payload = {
    id: game.id,
    board: game.board,
    turn: game.turn,
    players: { a: game.players.a.username, b: game.players.b.username },
    status: game.status,
    winner: game.winner
  };
  // emit to A
  const sockets = [game.players.a.socketId, game.players.b.socketId];
  sockets.forEach(sid => {
    if (!sid) return;
    const s = io.sockets.sockets.get(sid);
    if (s) s.emit('game_update', payload);
  });
}

// matchmaking: try to pair waiting user or set timeout for bot
function enqueuePlayer(username, socket){
  if (waiting && waiting.socket && waiting.username !== username){
    // match
    clearTimeout(waiting.timeoutId);
    const opponent = waiting;
    waiting = null;
    const game = createGame(opponent.username, opponent.socket, username, socket, false);
    // notify
    emitGameUpdate(game);
    if (opponent.socket) opponent.socket.emit('match_found', { gameId: game.id, side: 'a', opponent: username });
    socket.emit('match_found', { gameId: game.id, side: 'b', opponent: opponent.username });
    return game;
  } else {
    // set as waiting
    if (waiting && waiting.username === username){
      // already waiting (reconnect case) => ignore
      return null;
    }
    // clear previous waiting if exists
    if (waiting && waiting.timeoutId) clearTimeout(waiting.timeoutId);
    waiting = { username, socket, enqueueAt: Date.now() };
    // 10s timer to start bot
    waiting.timeoutId = setTimeout(() => {
      // start bot game
      if (!waiting) return;
      const user = waiting;
      waiting = null;
      const botName = 'BOT-CPU';
      const game = createGame(user.username, user.socket, botName, null, true);
      // bot is player B
      // send match_found
      user.socket.emit('match_found', { gameId: game.id, side: 'a', opponent: botName });
      // emit initial state
      emitGameUpdate(game);
    }, 10000);
    return null;
  }
}

// reconnection support
function tryReconnect(username, gameId, socket){
  const game = games.get(gameId);
  if (!game) return false;
  // find matching player slot
  for (const slot of ['a','b']){
    if (game.players[slot].username === username){
      // associate socket
      game.players[slot].socketId = socket.id;
      // clear any disconnect timer if present
      const t = game.reconnectTimers[username];
      if (t) {
        clearTimeout(t);
        delete game.reconnectTimers[username];
      }
      // send update
      socket.emit('reconnected', { gameId: game.id, side: slot });
      emitGameUpdate(game);
      return true;
    }
  }
  return false;
}

// handle move from socket
async function handleMove(socket, { gameId, col, username }){
  const game = games.get(gameId);
  if (!game) {
    socket.emit('error_msg', 'Game not found');
    return;
  }
  if (game.status !== 'playing'){
    socket.emit('error_msg','Game not playing');
    return;
  }
  // find player's slot
  let playerSlot = null;
  if (game.players.a.username === username) playerSlot = 'a';
  else if (game.players.b.username === username) playerSlot = 'b';
  else {
    socket.emit('error_msg','You are not a player in this game');
    return;
  }
  if (game.turn !== playerSlot){
    socket.emit('error_msg','Not your turn');
    return;
  }
  // apply move
  const token = game.players[playerSlot].token;
  const r = applyMove(game.board, col, token);
  if (r === null){
    socket.emit('error_msg','Invalid column');
    return;
  }

  // check win/draw
  if (checkWin(game.board, token)){
    // current player wins
    game.status = 'finished';
    game.winner = game.players[playerSlot].username;
    game.endedAt = Date.now();
    emitGameUpdate(game);
    await finalizeGame(game, { winner: playerSlot, reason: 'normal' });
    // notify clients
    return;
  }
  if (isBoardFull(game.board)){
    game.status = 'finished';
    game.winner = 'draw';
    game.endedAt = Date.now();
    emitGameUpdate(game);
    await finalizeGame(game, { winner: 'draw', reason: 'draw' });
    return;
  }

  // next turn
  game.turn = (game.turn === 'a') ? 'b' : 'a';
  emitGameUpdate(game);

  // if opponent is bot, make bot move quickly (short delay)
  const opponentSlot = game.turn;
  if (game.players[opponentSlot].isBot){
    setTimeout(async () => {
      if (game.status !== 'playing') return;
      const botToken = game.players[opponentSlot].token;
      const oppToken = token; // human token
      const chosen = botChooseColumn(game.board, botToken, oppToken);
      const rr = applyMove(game.board, chosen, botToken);
      // check win/draw
      if (checkWin(game.board, botToken)){
        game.status = 'finished';
        game.winner = game.players[opponentSlot].username;
        game.endedAt = Date.now();
        emitGameUpdate(game);
        await finalizeGame(game, { winner: opponentSlot, reason: 'bot' });
        return;
      }
      if (isBoardFull(game.board)){
        game.status = 'finished';
        game.winner = 'draw';
        game.endedAt = Date.now();
        emitGameUpdate(game);
        await finalizeGame(game, { winner: 'draw', reason: 'draw' });
        return;
      }
      // back to player
      game.turn = (game.turn === 'a') ? 'b' : 'a';
      emitGameUpdate(game);
    }, 400); // bot responds quickly
  }
}

// socket.io handlers
io.on('connection', (socket) => {
  console.log('conn', socket.id);

  socket.on('enqueue', ({ username }) => {
    socket.data.username = username;
    enqueuePlayer(username, socket);
  });

  socket.on('make_move', async ({ gameId, col, username }) => {
    try {
      await handleMove(socket, { gameId, col, username });
    } catch (err){
      console.error(err);
      socket.emit('error_msg', 'Server error');
    }
  });

  socket.on('reconnect_join', ({ username, gameId }) => {
    const ok = tryReconnect(username, gameId, socket);
    socket.emit('reconnect_result', { ok });
  });

  socket.on('disconnect', () => {
    console.log('disconnect', socket.id, socket.data.username);
    // if this socket belonged to waiting player, cancel bot timer
    if (waiting && waiting.socket && waiting.socket.id === socket.id){
      clearTimeout(waiting.timeoutId);
      waiting = null;
    }
    // if a socket disconnects from a game, start 30s timer to forfeit
    for (const [gameId, game] of games.entries()){
      for (const slot of ['a','b']){
        if (game.players[slot].socketId === socket.id){
          // nullify socketId but keep game
          const username = game.players[slot].username;
          game.players[slot].socketId = null;
          // start reconnect timer
          const t = setTimeout(async () => {
            // if still disconnected after 30s, opponent wins
            if (game.status !== 'playing') return;
            // determine opponent slot
            const oppSlot = (slot === 'a') ? 'b' : 'a';
            game.status = 'finished';
            game.winner = game.players[oppSlot].username;
            game.endedAt = Date.now();
            emitGameUpdate(game);
            await finalizeGame(game, { winner: oppSlot, reason: 'forfeit' });
          }, 30000);
          game.reconnectTimers[username] = t;
        }
      }
    }
  });
});

// simple endpoints for leaderboard and active games
app.get('/api/leaderboard', async (req, res) => {
  const data = await readData();
  res.json(data.leaderboard);
});

app.get('/api/active', (req, res) => {
  const arr = Array.from(games.values()).map(g => ({
    id: g.id,
    players: { a: g.players.a.username, b: g.players.b.username },
    status: g.status
  }));
  res.json(arr);
});

app.get('/api/ping', (req,res)=> res.send('ok'));

server.listen(PORT,"0.0.0.0", () => console.log(`Server listening on ${PORT}`));
