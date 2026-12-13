const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.get('/', (req, res) => res.send('Chess Royal Server is running!'));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const users = new Map();
const socketToName = new Map();
const pendingRequests = new Map();
const pendingAccepts = new Map();
const pendingChallenges = new Map();
let waitingPlayer = null;
const rooms = new Map();

io.on('connection', (socket) => {
  socket.on('register_user', (payload) => {
    const name = typeof payload === 'string' ? payload.trim() : (payload && payload.name ? String(payload.name).trim() : '');
    const email = (payload && typeof payload === 'object' && payload.email) ? String(payload.email).trim().toLowerCase() : '';
    const elo = (payload && typeof payload === 'object' && payload.elo) ? payload.elo : 800;
    if (!name) return;
    const key = name.toLowerCase();
    const prev = users.get(key);
    users.set(key, { name, email: email || (prev && prev.email) || '', elo, socketId: socket.id });
    socketToName.set(socket.id, name);

    if (pendingRequests.has(key)) {
      pendingRequests.get(key).forEach((from) => socket.emit('friend_request', { from, to: name }));
      pendingRequests.delete(key);
    }
    if (pendingAccepts.has(key)) {
      pendingAccepts.get(key).forEach((from) => socket.emit('friend_accepted', { from, to: name }));
      pendingAccepts.delete(key);
    }
  });

  socket.on('claim_nickname', ({ name, email, elo } = {}, cb) => {
    const clean = (name || '').trim();
    const key = clean.toLowerCase();
    const em = (email || '').trim().toLowerCase();
    if (clean.length < 2) return cb && cb({ ok: false, error: 'too_short' });
    const existing = users.get(key);
    if (existing && existing.email && em && existing.email !== em) return cb && cb({ ok: false, error: 'taken' });
    if (existing && !existing.email && existing.socketId && existing.socketId !== socket.id) return cb && cb({ ok: false, error: 'taken' });
    const oldName = socketToName.get(socket.id);
    if (oldName && oldName.toLowerCase() !== key) {
      const oldRec = users.get(oldName.toLowerCase());
      if (oldRec && (!em || oldRec.email === em)) users.delete(oldName.toLowerCase());
    }
    users.set(key, { name: clean, email: em || (existing && existing.email) || '', elo: elo || (existing && existing.elo) || 800, socketId: socket.id });
    socketToName.set(socket.id, clean);
    if (cb) cb({ ok: true, name: clean });
  });

  socket.on('search_users', ({ query } = {}) => {
    const q = (query || '').trim().toLowerCase();
    const me = (socketToName.get(socket.id) || '').toLowerCase();
    if (q.length < 2) return socket.emit('search_users_result', []);
    const res = [];
    for (const [k, u] of users.entries()) {
      if (k !== me && k.includes(q)) res.push({ name: u.name, elo: u.elo });
      if (res.length >= 20) break;
    }
    socket.emit('search_users_result', res);
  });

  socket.on('friend_request', ({ from, to } = {}) => {
    if (!from || !to) return;
    const key = to.trim().toLowerCase();
    const target = users.get(key);
    if (target && target.socketId) {
      io.to(target.socketId).emit('friend_request', { from, to: target.name });
    } else {
      if (!pendingRequests.has(key)) pendingRequests.set(key, new Set());
      pendingRequests.get(key).add(from);
    }
  });

  socket.on('friend_accept', ({ from, to } = {}) => {
    if (!from || !to) return;
    const key = to.trim().toLowerCase();
    const target = users.get(key);
    if (target && target.socketId) {
      io.to(target.socketId).emit('friend_accepted', { from, to: target.name });
    } else {
      if (!pendingAccepts.has(key)) pendingAccepts.set(key, new Set());
      pendingAccepts.get(key).add(from);
    }
  });

  socket.on('friend_challenge', ({ from, fromElo, to, tc, side } = {}) => {
    if (!from || !to) return;
    const target = users.get(to.trim().toLowerCase());
    if (!target || !target.socketId) {
      return socket.emit('challenge_offline', { to });
    }
    const challengeId = `ch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    pendingChallenges.set(challengeId, {
      fromSocketId: socket.id, from, fromElo: fromElo || 800,
      toSocketId: target.socketId, to: target.name, toElo: target.elo || 800,
      tc: tc || { sec: 600, inc: 0, lbl: '10 րոպե' }, side: side || 'r'
    });
    io.to(target.socketId).emit('friend_challenge', { challengeId, from, fromElo: fromElo || 800, tc });
  });

  socket.on('challenge_response', ({ challengeId, accept } = {}) => {
    const ch = pendingChallenges.get(challengeId);
    if (!ch) return;
    pendingChallenges.delete(challengeId);
    const p1 = io.sockets.sockets.get(ch.fromSocketId);
    const p2 = io.sockets.sockets.get(ch.toSocketId);
    if (!accept) {
      if (p1) p1.emit('challenge_declined', { by: ch.to });
      return;
    }
    if (!p1 || !p2) return;
    const roomId = `room_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    p1.join(roomId);
    p2.join(roomId);
    let c1 = ch.side === 'w' ? 'w' : (ch.side === 'b' ? 'b' : (Math.random() < 0.5 ? 'w' : 'b'));
    let c2 = c1 === 'w' ? 'b' : 'w';
    rooms.set(roomId, { w: c1 === 'w' ? p1.id : p2.id, b: c1 === 'b' ? p1.id : p2.id });
    p1.emit('assigned_color', { color: c1, roomId, oppName: ch.to, oppElo: ch.toElo, tc: ch.tc });
    p2.emit('assigned_color', { color: c2, roomId, oppName: ch.from, oppElo: ch.fromElo, tc: ch.tc });
    io.to(roomId).emit('match_start');
  });

  socket.on('cancel_challenge', ({ to } = {}) => {
    for (const [cid, ch] of pendingChallenges.entries()) {
      if (ch.fromSocketId === socket.id && (!to || ch.to.toLowerCase() === to.toLowerCase())) {
        pendingChallenges.delete(cid);
        const tSock = io.sockets.sockets.get(ch.toSocketId);
        if (tSock) tSock.emit('challenge_cancelled');
      }
    }
  });

  socket.on('chat_message', ({ from, to, text } = {}) => {
    if (!from || !to || !text) return;
    const target = users.get(to.trim().toLowerCase());
    if (target && target.socketId) {
      io.to(target.socketId).emit('chat_message', { from, to: target.name, text });
    }
  });

  socket.on('find_match', (info = {}) => {
    const myName = (info && info.name) || socketToName.get(socket.id) || 'Խաղացող';
    const myElo = (info && info.elo) || 800;
    if (waitingPlayer && waitingPlayer.socket.id !== socket.id) {
      const p1 = waitingPlayer;
      const p2 = { socket, name: myName, elo: myElo };
      waitingPlayer = null;
      const roomId = `room_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      p1.socket.join(roomId);
      p2.socket.join(roomId);
      rooms.set(roomId, { w: p1.socket.id, b: p2.socket.id });
      p1.socket.emit('assigned_color', { color: 'w', roomId, oppName: p2.name, oppElo: p2.elo });
      p2.socket.emit('assigned_color', { color: 'b', roomId, oppName: p1.name, oppElo: p1.elo });
      io.to(roomId).emit('match_start');
    } else {
      waitingPlayer = { socket, name: myName, elo: myElo };
      socket.emit('searching');
    }
  });

  socket.on('cancel_search', () => {
    if (waitingPlayer && waitingPlayer.socket.id === socket.id) waitingPlayer = null;
  });

  socket.on('move', ({ roomId, move } = {}) => {
    if (roomId && move) socket.to(roomId).emit('opponent_move', move);
  });

  socket.on('disconnect', () => {
    if (waitingPlayer && waitingPlayer.socket.id === socket.id) waitingPlayer = null;
    for (const [cid, ch] of pendingChallenges.entries()) {
      if (ch.fromSocketId === socket.id) {
        pendingChallenges.delete(cid);
        const tSock = io.sockets.sockets.get(ch.toSocketId);
        if (tSock) tSock.emit('challenge_cancelled');
      }
    }
    for (const [roomId, r] of rooms.entries()) {
      if (r.w === socket.id || r.b === socket.id) {
        socket.to(roomId).emit('opponent_left');
        rooms.delete(roomId);
      }
    }
    const nm = socketToName.get(socket.id);
    if (nm) {
      const cur = users.get(nm.toLowerCase());
      if (cur && cur.socketId === socket.id) {
        users.set(nm.toLowerCase(), { name: cur.name, email: cur.email || '', elo: cur.elo, socketId: null });
      }
      socketToName.delete(socket.id);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Chess server listening on', PORT));
                                                                 
