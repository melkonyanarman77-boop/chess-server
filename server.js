const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

io.on('connection', (socket) => {
  socket.on('join_room', (roomId) => {
    const room = io.sockets.adapter.rooms.get(roomId);
    const count = room ? room.size : 0;
    if (count >= 2) {
      socket.emit('room_full');
      return;
    }
    socket.join(roomId);
    const color = count === 0 ? 'w' : 'b';
    socket.emit('assigned_color', color);
    if (count === 1) {
      io.to(roomId).emit('match_start');
    }
  });

  socket.on('move', ({ roomId, move }) => {
    socket.to(roomId).emit('opponent_move', move);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Server running on', PORT));
        
