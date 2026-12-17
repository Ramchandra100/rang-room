const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const io = new Server(server);
const rooms = new Map(); // code -> room (memory only)
const COLORS = ['r', 'y', 'g', 'b'];

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function newDeck() {
  const d = []; let id = 0;
  const add = (c, v) => d.push({ id: id++, c, v });
  for (const c of COLORS) {
    add(c, '0');
    for (const v of ['1','2','3','4','5','6','7','8','9','skip','rev','+2']) { add(c, v); add(c, v); }
  }
  for (let i = 0; i < 4; i++) { add('w', 'wild'); add('w', '+4'); }
  return shuffle(d);
}
function newCode() {
  let code;
  do code = Array.from({ length: 4 }, () => String.fromCharCode(65 + crypto.randomInt(26))).join('');
  while (rooms.has(code));
  return code;
}
function draw(room, p, n) {
  for (let i = 0; i < n; i++) {
    if (!room.deck.length) room.deck = shuffle(room.pile.splice(0, room.pile.length - 1));
    if (room.deck.length) p.hand.push(room.deck.pop());
  }
  p.said = false;
}
const top = r => r.pile[r.pile.length - 1];
const fits = (r, card) => card.c === 'w' || card.c === r.color || card.v === top(r).v;
const at = (r, steps) => { const n = r.players.length; return (((r.turn + r.dir * steps) % n) + n) % n; };
function advance(r, steps = 1) { r.turn = at(r, steps); r.drawn = null; }

function send(r) {
  for (const p of r.players) {
    if (!p.sid) continue;
    const me = r.players.indexOf(p);
    io.to(p.sid).emit('state', {
      code: r.code, status: r.status, me, host: r.host === p.token, turn: r.turn, dir: r.dir,
      color: r.color, top: r.pile.length ? top(r) : null, log: r.log, winner: r.winner,
      drawn: me === r.turn ? r.drawn : null,
      hand: p.hand.map(c => ({ ...c, ok: r.status === 'play' && me === r.turn && fits(r, c) && (r.drawn === null || r.drawn === c.id) })),
      players: r.players.map(q => ({ name: q.name, cards: q.hand.length, online: !!q.sid, said: q.said }))
    });
  }
}
function start(r) {
  r.deck = newDeck(); r.status = 'play'; r.dir = 1; r.winner = null; r.drawn = null;
  r.turn = crypto.randomInt(r.players.length);
  for (const p of r.players) { p.hand = []; draw(r, p, 7); }
  const i = r.deck.findIndex(c => /^\d$/.test(c.v));
  r.pile = r.deck.splice(i, 1);
  r.color = top(r).c;
  r.log = 'Game started';
}
function removePlayer(r, i) {
  const [p] = r.players.splice(i, 1);
  if (!r.players.length) return rooms.delete(r.code);
  if (r.host === p.token) r.host = r.players[0].token;
  if (r.status === 'play') {
    r.pile.unshift(...p.hand);
    if (i < r.turn) r.turn--;
    else if (i === r.turn) { if (r.dir < 0) r.turn--; r.drawn = null; }
    r.turn = (r.turn + r.players.length) % r.players.length;
    if (r.players.length === 1) { r.status = 'over'; r.winner = r.players[0].name; }
  }
  r.log = `${p.name} left`;
  send(r);
}

io.on('connection', socket => {
  let room = null, token = null;
  const me = () => room ? room.players.findIndex(p => p.token === token) : -1;
  const myTurn = () => room && room.status === 'play' && me() === room.turn;
  const fail = m => socket.emit('oops', m);
  const clean = n => String(n || '').trim().slice(0, 14);

  function enter(r, name) {
    token = crypto.randomUUID(); room = r;
    r.players.push({ token, name, sid: socket.id, hand: [], said: false });
    socket.emit('joined', { code: r.code, token });
    r.log = `${name} joined`;
    send(r);
  }
  function leave() { const i = me(); if (i >= 0) removePlayer(room, i); room = null; }

  socket.on('create', name => {
    if (!clean(name)) return fail('Enter your name first.');
    leave();
    const r = { code: newCode(), players: [], status: 'lobby', pile: [], deck: [], turn: 0, dir: 1, drawn: null };
    rooms.set(r.code, r);
    enter(r, clean(name));
    r.host = token; send(r);
  });
  socket.on('join', d => {
    const name = clean(d && d.name), r = rooms.get(String(d && d.code).toUpperCase());
    if (!name) return fail('Enter your name first.');
    if (!r) return fail('No room has that code. Check the 4 letters.');
    if (r.status === 'play') return fail('That game has already started.');
    if (r.players.length >= 8) return fail('That room is full (8 players).');
    if (r.players.some(p => p.name.toLowerCase() === name.toLowerCase())) return fail('That name is taken in this room.');
    leave(); enter(r, name);
  });
  socket.on('rejoin', d => {
    const r = rooms.get(d && d.code), p = r && r.players.find(q => q.token === d.token);
    if (!p) return socket.emit('gone');
    room = r; token = p.token; p.sid = socket.id; send(r);
  });
  socket.on('start', () => {
    if (!room || room.host !== token || room.status === 'play') return;
    if (room.players.length < 2) return fail('You need at least 2 players.');
    start(room); send(room);
  });
  socket.on('play', d => {
    if (!myTurn() || !d) return;
    const p = room.players[me()], card = p.hand.find(c => c.id === d.id);
    if (!card || !fits(room, card) || (room.drawn !== null && room.drawn !== card.id)) return;
    if (card.c === 'w' && !COLORS.includes(d.color)) return;
    p.hand.splice(p.hand.indexOf(card), 1);
    room.pile.push(card);
    room.color = card.c === 'w' ? d.color : card.c;
    room.log = `${p.name} played a card`;
    if (!p.hand.length) { room.status = 'over'; room.winner = p.name; return send(room); }
    let steps = 1;
    if (card.v === 'rev') { room.dir *= -1; if (room.players.length === 2) steps = 2; }
    if (card.v === 'skip') steps = 2;
    if (card.v === '+2' || card.v === '+4') {
      const victim = room.players[at(room, 1)];
      draw(room, victim, Number(card.v[1])); steps = 2;
      room.log = `${victim.name} draws ${card.v[1]}`;
    }
    advance(room, steps); send(room);
  });
  socket.on('draw', () => {
    if (!myTurn() || room.drawn !== null) return;
    const p = room.players[me()], before = p.hand.length;
    draw(room, p, 1);
    const card = p.hand[before];
    room.log = `${p.name} drew a card`;
    if (card && fits(room, card)) room.drawn = card.id; else advance(room);
    send(room);
  });
  socket.on('pass', () => { if (myTurn() && room.drawn !== null) { advance(room); send(room); } });
  socket.on('last', () => {
    const p = room && room.players[me()];
    if (!p || room.status !== 'play' || p.hand.length > 2) return;
    p.said = true; room.log = `${p.name}: last card!`; send(room);
  });
  socket.on('catch', () => {
    if (!room || room.status !== 'play') return;
    const q = room.players.find((p, i) => i !== me() && p.hand.length === 1 && !p.said);
    if (!q) return;
    draw(room, q, 2); room.log = `${q.name} was caught and draws 2`; send(room);
  });
  socket.on('skipAway', () => { // host moves on when the current player is offline
    if (!room || room.host !== token || room.status !== 'play' || room.players[room.turn].sid) return;
    advance(room); send(room);
  });
  socket.on('leave', leave);
  socket.on('disconnect', () => {
    const p = room && room.players[me()];
    if (!p || p.sid !== socket.id) return;
    p.sid = null; send(room);
    const r = room;
    setTimeout(() => { if (r.players.every(q => !q.sid)) rooms.delete(r.code); }, 10 * 60 * 1000);
  });
});

server.listen(process.env.PORT || 5000, () => console.log('Rang Room running on port ' + (process.env.PORT || 5000)));
