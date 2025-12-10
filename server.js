// server.js
const express = require('express');
const app = express();
const http = require('http').createServer(app);
const { Server } = require('socket.io');
const io = new Server(http);

const PORT = process.env.PORT || 3000;

// Her tur için süre (ms)
const TURN_DURATION_MS = 20000;

// Oyun durumu
const game = {
  players: [],         // { id, name, score }
  hostId: null,
  currentTurnIndex: 0,
  usedWords: new Set(),
  lastWord: null,
  expectedPlayers: null,
  started: false,
  turnDeadline: null,
  turnTimer: null
};

function getPublicState() {
  return {
    players: game.players.map(p => ({
      id: p.id,
      name: p.name,
      score: p.score || 0
    })),
    hostId: game.hostId,
    currentTurnIndex: game.currentTurnIndex,
    lastWord: game.lastWord,
    usedWords: Array.from(game.usedWords),
    expectedPlayers: game.expectedPlayers,
    started: game.started,
    turnDeadline: game.turnDeadline
  };
}

function broadcastState() {
  io.emit('state', getPublicState());
}

// Yeni tur için süre ayarlayan fonksiyon
function scheduleNextTurnTimer() {
  // Eski timer'ı temizle
  if (game.turnTimer) {
    clearTimeout(game.turnTimer);
    game.turnTimer = null;
  }

  // Oyun yoksa / oyuncu yoksa -> deadline sıfır, state yayınla
  if (!game.started || game.players.length === 0) {
    game.turnDeadline = null;
    broadcastState();
    return;
  }

  // Yeni deadline
  game.turnDeadline = Date.now() + TURN_DURATION_MS;

  // Deadline değiştiği anda state yayınla → client tam 20sn’ye yakın görsün
  broadcastState();

  // Süre dolunca ceza + sıra geçişi + yeni timer
  game.turnTimer = setTimeout(() => {
    const currentPlayer = game.players[game.currentTurnIndex];
    if (currentPlayer) {
      currentPlayer.score = Math.max(0, (currentPlayer.score || 0) - 1);
    }

    if (game.players.length > 0) {
      game.currentTurnIndex =
        (game.currentTurnIndex + 1) % game.players.length;
    }

    // Yeni tur için tekrar süre ayarla ve state yayınla
    scheduleNextTurnTimer();
  }, TURN_DURATION_MS);
}

app.use(express.static('public'));

io.on('connection', (socket) => {
  console.log('Yeni bağlantı:', socket.id);

  socket.on('join', (name) => {
    const trimmedName = (name || '').trim();
    if (!trimmedName) {
      socket.emit('errorMessage', 'İsim boş olamaz.');
      return;
    }

    if (game.players.some(p => p.id === socket.id)) {
      return;
    }

    game.players.push({ id: socket.id, name: trimmedName, score: 0 });

    if (!game.hostId) {
      game.hostId = socket.id;
    }

    broadcastState();
  });

  socket.on('setExpectedPlayers', (count) => {
    if (socket.id !== game.hostId || game.started) return;

    const n = Number(count);
    if (!Number.isInteger(n) || n < 2) {
      socket.emit('errorMessage', 'Oyuncu sayısı en az 2 olmalı.');
      return;
    }
    game.expectedPlayers = n;
    broadcastState();
  });

  socket.on('startGame', () => {
    if (socket.id !== game.hostId) return;
    if (game.started) return;

    if (game.players.length < 2) {
      socket.emit('errorMessage', 'En az 2 oyuncu gerekiyor.');
      return;
    }

    if (game.expectedPlayers && game.players.length !== game.expectedPlayers) {
      socket.emit(
        'errorMessage',
        `Şu anda ${game.players.length} oyuncu var, beklenen: ${game.expectedPlayers}.`
      );
      return;
    }

    game.started = true;
    game.currentTurnIndex = 0;
    game.usedWords.clear();
    game.lastWord = null;

    // Timer + state bu fonksiyon içinde hallediliyor
    scheduleNextTurnTimer();
  });

  socket.on('playWord', (word) => {
    if (!game.started) {
      socket.emit('errorMessage', 'Oyun henüz başlamadı.');
      return;
    }

    const playerIndex = game.players.findIndex(p => p.id === socket.id);
    if (playerIndex === -1) {
      socket.emit('errorMessage', 'Oyunda değilsin.');
      return;
    }

    if (playerIndex !== game.currentTurnIndex) {
      socket.emit('errorMessage', 'Sıra sende değil.');
      return;
    }

    const trimmed = (word || '').trim().toLowerCase();

    // Sunucu tarafı güvenlik / doğrulama
    if (!trimmed) {
      socket.emit('errorMessage', 'Kelime boş olamaz.');
      return;
    }
    if (!/^[a-z]+$/.test(trimmed)) {
      socket.emit('errorMessage', 'Sadece İngilizce harf kullan.');
      return;
    }
    if (trimmed.length > 20) {
      socket.emit('errorMessage', 'Kelime çok uzun (max 20 harf).');
      return;
    }

    if (game.usedWords.has(trimmed)) {
      socket.emit('errorMessage', 'Bu kelime zaten kullanıldı.');
      return;
    }

    if (game.lastWord) {
      const lastChar = game.lastWord.slice(-1);
      const firstChar = trimmed[0];
      if (lastChar !== firstChar) {
        socket.emit(
          'errorMessage',
          `Kelime "${lastChar}" harfi ile başlamalı.`
        );
        return;
      }
    }

    // Kelime kabul → puan
    const player = game.players[playerIndex];
    const base = 1;
    const lengthBonus = Math.max(0, trimmed.length - 4);
    player.score = (player.score || 0) + base + lengthBonus;

    game.usedWords.add(trimmed);
    game.lastWord = trimmed;

    // Sırayı değiştir
    game.currentTurnIndex =
      (game.currentTurnIndex + 1) % game.players.length;

    // Yeni tur için süre reset + state
    scheduleNextTurnTimer();
  });

  socket.on('disconnect', () => {
    console.log('Koptu:', socket.id);

    const idx = game.players.findIndex(p => p.id === socket.id);
    if (idx !== -1) {
      game.players.splice(idx, 1);

      if (game.hostId === socket.id) {
        game.hostId = game.players[0]?.id || null;
      }

      if (game.players.length === 0) {
        game.hostId = null;
        game.currentTurnIndex = 0;
        game.usedWords.clear();
        game.lastWord = null;
        game.expectedPlayers = null;
        game.started = false;
        scheduleNextTurnTimer(); // deadline=null + state
        return;
      }

      if (game.currentTurnIndex >= game.players.length) {
        game.currentTurnIndex = 0;
      }

      // Oyuncu sayısı 1'e düştüyse oyunu durdur
      if (game.started && game.players.length < 2) {
        game.started = false;
        scheduleNextTurnTimer();
      } else {
        broadcastState();
      }
    } else {
      broadcastState();
    }
  });
});

http.listen(PORT, () => {
  console.log(`Sunucu ${PORT} portunda çalışıyor`);
});
