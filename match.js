// Lógica da partida (autoridade: vida, dano, vencedor).
// Independente de transporte: roda no servidor Node (PC) ou dentro do celular host.
//
//   const match = new Match((connId, msg) => { ...enviar msg para a conexão... });
//   match.handle(connId, msgObj);   // mensagem recebida
//   match.disconnect(connId);       // conexão caiu

export const MAX_HP = 100;
export const DAMAGE = { head: 35, torso: 20, limb: 12 };
const MIN_SHOT_INTERVAL_MS = 250; // anti-spam
const COUNTDOWN_S = 3;

export class Match {
  constructor(send, log = () => {}) {
    this.send = send;
    this.log = log;
    this.players = []; // { connId, id, name, hp, ready, lastShot }
    this.phase = 'lobby'; // lobby | countdown | playing | over
    this.timer = null;
    this.nextId = 1;
  }

  // ---------- util ----------
  sendTo(p, msg) { this.send(p.connId, msg); }
  broadcast(msg) { for (const p of this.players) this.sendTo(p, msg); }
  byConn(connId) { return this.players.find((p) => p.connId === connId); }
  opponentOf(p) { return this.players.find((o) => o !== p); }
  syncState() {
    this.broadcast({
      type: 'state',
      phase: this.phase,
      maxHp: MAX_HP,
      players: this.players.map((p) => ({ id: p.id, name: p.name, hp: p.hp, ready: p.ready })),
    });
  }

  resetToLobby() {
    clearInterval(this.timer);
    this.timer = null;
    this.phase = 'lobby';
    for (const p of this.players) { p.hp = MAX_HP; p.ready = false; }
  }

  maybeStart() {
    if (this.phase !== 'lobby') return;
    if (this.players.length !== 2 || !this.players.every((p) => p.ready)) return;
    this.phase = 'countdown';
    for (const p of this.players) p.hp = MAX_HP;
    let n = COUNTDOWN_S;
    this.syncState();
    this.broadcast({ type: 'countdown', n });
    this.timer = setInterval(() => {
      n -= 1;
      if (n > 0) {
        this.broadcast({ type: 'countdown', n });
      } else {
        clearInterval(this.timer);
        this.timer = null;
        this.phase = 'playing';
        this.broadcast({ type: 'start' });
        this.syncState();
      }
    }, 1000);
  }

  shot(shooter, part) {
    if (this.phase !== 'playing') return;
    const now = Date.now();
    if (now - shooter.lastShot < MIN_SHOT_INTERVAL_MS) return;
    shooter.lastShot = now;

    const target = this.opponentOf(shooter);
    if (!target) return;
    this.sendTo(target, { type: 'enemyShot' });

    if (!Object.prototype.hasOwnProperty.call(DAMAGE, part)) return; // errou
    const damage = DAMAGE[part];
    target.hp = Math.max(0, target.hp - damage);
    const kill = target.hp === 0;

    this.sendTo(shooter, { type: 'hitConfirm', damage, part, targetHp: target.hp, kill });
    this.sendTo(target, { type: 'damaged', damage, part, hp: target.hp });
    this.syncState();

    if (kill) {
      this.phase = 'over';
      for (const p of this.players) p.ready = false;
      this.broadcast({ type: 'gameOver', winnerId: shooter.id, winnerName: shooter.name });
      this.syncState();
    }
  }

  // ---------- entrada ----------
  handle(connId, msg) {
    if (!msg || typeof msg !== 'object') return;
    let me = this.byConn(connId);

    if (msg.type === 'join') {
      if (me) return;
      if (this.players.length >= 2) {
        this.send(connId, { type: 'full' });
        return;
      }
      const id = this.nextId++;
      const name = String(msg.name || '').trim().slice(0, 16) || `Jogador ${id}`;
      me = { connId, id, name, hp: MAX_HP, ready: false, lastShot: 0 };
      this.players.push(me);
      this.send(connId, { type: 'welcome', id, maxHp: MAX_HP, damage: DAMAGE });
      this.log(`[+] ${name} entrou (${this.players.length}/2)`);
      this.syncState();
      return;
    }
    if (!me) return;

    switch (msg.type) {
      case 'ready':
        if (this.phase === 'lobby' || this.phase === 'over') {
          if (this.phase === 'over') this.resetToLobby();
          me.ready = !!msg.ready;
          this.syncState();
          this.maybeStart();
        }
        break;
      case 'shot':
        this.shot(me, msg.part);
        break;
      case 'ping':
        this.sendTo(me, { type: 'pong', t: msg.t });
        break;
    }
  }

  disconnect(connId) {
    const me = this.byConn(connId);
    if (!me) return;
    this.players.splice(this.players.indexOf(me), 1);
    this.log(`[-] ${me.name} saiu (${this.players.length}/2)`);
    if (this.phase !== 'lobby') this.broadcast({ type: 'opponentLeft', name: me.name });
    this.resetToLobby();
    this.syncState();
  }

  destroy() {
    clearInterval(this.timer);
    this.timer = null;
  }
}
