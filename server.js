const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.get('/', (req, res) => res.send('SUB 10 server OK'));
app.get('/health', (req, res) => res.json({ ok: true }));

const CARD_VALUES = [0, 1, 2, 3];
const COPIES_PER_VALUE = 10;
const TURN_DURATION_MS = 20000;
const BET_OPTIONS = [10, 20, 50, 100];
const ONLINE_LIMIT_SETS = [
  { name: 'Facil', limits: [10, 12, 15] },
  { name: 'Normal', limits: [15, 20, 25] },
  { name: 'Dificil', limits: [30, 35, 40] }
];

const rooms = new Map();

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function buildDeck() {
  const deck = [];
  for (const v of CARD_VALUES) for (let i = 0; i < COPIES_PER_VALUE; i++) deck.push(v);
  return shuffle(deck);
}

function getLimit(room, round) {
  const limits = ONLINE_LIMIT_SETS[room.limitSet].limits;
  const idx = Math.min(Math.max(round - 1, 0), limits.length - 1);
  return limits[idx];
}

function clearTimers(room) {
  if (room.timer) { clearInterval(room.timer); room.timer = null; }
  if (room.advanceTimer) { clearTimeout(room.advanceTimer); room.advanceTimer = null; }
  if (room.autoRoundTimer) { clearTimeout(room.autoRoundTimer); room.autoRoundTimer = null; }
}

function broadcastGameState(room) {
  room.players.forEach((p, idx) => {
    const playerList = room.players.map((pl) => ({
      name: pl.name,
      avatar: pl.avatar,
      deck: pl.deck,
      frame: pl.frame,
      ring: pl.ring,
      cardCount: pl.hand.length,
      eliminated: pl.eliminated,
      safe: pl.safe,
      isHost: pl.isHost
    }));
    const gs = {
      roomCode: room.code,
      myIndex: idx,
      players: playerList,
      hostSocketId: room.hostSocketId,
      phase: room.phase,
      bet: room.bet,
      round: room.round,
      limit: room.limit,
      total: room.total,
      deckCount: room.deck.length,
      lastCard: room.lastCard,
      lastPlayer: room.lastPlayer,
      turnIndex: room.turnIndex,
      myHand: p.hand.slice()
    };
    io.to(p.socketId).emit('gameState', gs);
  });
}

function startTurnTimer(room) {
  clearTimers(room);
  room.turnDeadline = Date.now() + TURN_DURATION_MS;
  room.timer = setInterval(() => {
    if (room.locked || room.gameOver || room.phase !== 'playing') {
      clearTimers(room);
      return;
    }
    const remaining = Math.max(0, room.turnDeadline - Date.now());
    if (remaining <= 0) {
      clearTimers(room);
      const current = room.players[room.turnIndex];
      if (current && !current.eliminated && !current.safe && current.hand.length > 0) {
        const idx = Math.floor(Math.random() * current.hand.length);
        handlePlayCard(room, room.turnIndex, idx, true);
      }
    }
  }, 80);
}

function advanceTurn(room) {
  const n = room.players.length;
  let idx = (room.turnIndex + 1) % n;
  for (let i = 0; i < n; i++) {
    if (!room.players[idx].eliminated && !room.players[idx].safe) {
      room.turnIndex = idx;
      return;
    }
    idx = (idx + 1) % n;
  }
}

function startRound(room, startingIndex) {
  room.deck = buildDeck();
  room.total = 0;
  room.limit = getLimit(room, room.round);
  room.lastCard = null;
  room.lastPlayer = null;
  room.locked = false;
  room.gameOver = false;

  for (const p of room.players) {
    p.safe = false;
    p.hand = [];
    if (!p.eliminated) {
      for (let i = 0; i < 4; i++) p.hand.push(room.deck.pop());
    }
  }

  const n = room.players.length;
  let idx = startingIndex % n;
  for (let i = 0; i < n; i++) {
    if (!room.players[idx].eliminated) {
      room.turnIndex = idx;
      break;
    }
    idx = (idx + 1) % n;
  }

  broadcastGameState(room);
  startTurnTimer(room);
}

function startNewGame(room) {
  room.phase = 'playing';
  room.round = 1;
  room.gameOver = false;
  for (const p of room.players) {
    p.eliminated = false;
    p.safe = false;
    p.hand = [];
  }
  room.locked = false;
  startRound(room, 0);
}

function handlePlayCard(room, playerIndex, handIndex, isTimeout) {
  if (room.locked || room.gameOver || room.phase !== 'playing') return;
  if (playerIndex !== room.turnIndex) return;

  const player = room.players[playerIndex];
  if (!player || handIndex < 0 || handIndex >= player.hand.length) return;

  clearTimers(room);

  const cardVal = player.hand.splice(handIndex, 1)[0];
  room.lastCard = cardVal;
  room.lastPlayer = playerIndex;
  room.total += cardVal;

  // Elimination
  if (room.total >= room.limit) {
    player.eliminated = true;
    room.locked = true;
    broadcastGameState(room);

    const remaining = room.players.filter((p) => !p.eliminated);
    if (remaining.length === 1) {
      room.gameOver = true;
      room.phase = 'game_over';
      broadcastGameState(room);
    } else {
      room.round += 1;
      room.autoRoundTimer = setTimeout(() => {
        startRound(room, (playerIndex + 1) % room.players.length);
      }, 650);
    }
    return;
  }

  // Survive
  if (room.deck.length > 0) {
    player.hand.push(room.deck.pop());
  } else if (player.hand.length === 0) {
    player.safe = true;
  }

  const stillPlaying = room.players.filter((p) => !p.eliminated && !p.safe);
  if (stillPlaying.length === 0) {
    room.locked = true;
    room.round += 1;
    broadcastGameState(room);
    room.autoRoundTimer = setTimeout(() => {
      startRound(room, (playerIndex + 1) % room.players.length);
    }, 700);
    return;
  }

  room.locked = true;
  broadcastGameState(room);
  room.advanceTimer = setTimeout(() => {
    room.advanceTimer = null;
    room.locked = false;
    advanceTurn(room);
    broadcastGameState(room);
    startTurnTimer(room);
  }, 420);
}

io.on('connection', (socket) => {
  socket.on('createRoom', (data) => {
    const code = generateCode();
    const room = {
      code,
      players: [],
      hostSocketId: socket.id,
      phase: 'lobby',
      bet: (typeof data.bet === 'number' && BET_OPTIONS.includes(data.bet)) ? data.bet : 10,
      limitSet: (typeof data.limitSet === 'number' && data.limitSet >= 0 && data.limitSet < ONLINE_LIMIT_SETS.length) ? data.limitSet : 1,
      round: 1,
      total: 0,
      limit: 0,
      deck: [],
      lastCard: null,
      lastPlayer: null,
      turnIndex: 0,
      locked: false,
      gameOver: false,
      timer: null,
      advanceTimer: null,
      autoRoundTimer: null
    };
    const player = {
      socketId: socket.id,
      name: data.playerName || 'Jugador',
      avatar: data.avatar,
      deck: data.deck || 'classic',
      frame: data.frame || 'none',
      ring: data.ring || 'none',
      hand: [],
      eliminated: false,
      safe: false,
      isHost: true
    };
    room.players.push(player);
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerIndex = 0;
    broadcastGameState(room);
  });

  socket.on('joinRoom', (data) => {
    const room = rooms.get(data.roomCode);
    if (!room) {
      socket.emit('roomError', { message: 'Sala no encontrada' });
      return;
    }
    if (room.phase !== 'lobby') {
      socket.emit('roomError', { message: 'La partida ya comenzó' });
      return;
    }
    if (room.players.length >= 4) {
      socket.emit('roomError', { message: 'Sala llena' });
      return;
    }
    const player = {
      socketId: socket.id,
      name: data.playerName || 'Jugador',
      avatar: data.avatar,
      deck: data.deck || 'classic',
      frame: data.frame || 'none',
      ring: data.ring || 'none',
      hand: [],
      eliminated: false,
      safe: false,
      isHost: false
    };
    room.players.push(player);
    socket.join(data.roomCode);
    socket.data.roomCode = data.roomCode;
    socket.data.playerIndex = room.players.length - 1;
    broadcastGameState(room);
  });

  socket.on('setBet', (data) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    if (socket.id !== room.hostSocketId) return;
    if (typeof data.bet === 'number' && BET_OPTIONS.includes(data.bet)) {
      room.bet = data.bet;
      broadcastGameState(room);
    }
  });

  socket.on('startGame', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    if (socket.id !== room.hostSocketId) return;
    if (room.phase !== 'lobby') return;
    if (room.players.length < 2) return;
    startNewGame(room);
  });

  socket.on('playCard', (data) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const playerIndex = room.players.findIndex((p) => p.socketId === socket.id);
    if (playerIndex < 0) return;
    const handIndex = (typeof data.cardIndex === 'number') ? data.cardIndex : -1;
    handlePlayCard(room, playerIndex, handIndex, false);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const idx = room.players.findIndex((p) => p.socketId === socket.id);
    if (idx < 0) return;
    // Remove player if still in lobby; otherwise mark eliminated.
    if (room.phase === 'lobby') {
      room.players.splice(idx, 1);
      room.players.forEach((p, i) => { p.isHost = (i === 0); });
      if (room.players.length > 0) room.hostSocketId = room.players[0].socketId;
      if (room.players.length === 0) {
        clearTimers(room);
        rooms.delete(room.code);
      } else {
        broadcastGameState(room);
      }
    } else {
      room.players[idx].eliminated = true;
      broadcastGameState(room);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('SUB 10 server listening on port', PORT);
});