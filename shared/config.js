// Shared gameplay constants. Used by the offline client now, and by the
// authoritative server from PHASE 3 on. Keep presentation-only values
// (kick, draw time) here too for now; the server simply ignores them.

export const PLAYER = {
  radius: 0.4,
  height: 1.7,
  eye: 1.6,
  walkSpeed: 5,
  dashSpeed: 8,
  gravity: 22,
  jumpVelocity: 7.5,
  stepHeight: 0.55,
  maxHp: 100,
};

// Weapon table, values identical to v0.1.
// mag: magazine size / cd: seconds between shots / rl: reload seconds
// pel: pellets per shot / spr: spread / dmg: damage per pellet
// rec: recoil pitch / draw: draw seconds / kick: viewmodel kick
export const WEAPONS = [
  { name: 'ライフル', mag: 30, cd: 0.1, rl: 1.2, pel: 1, spr: 0.006, dmg: 34, auto: true, rec: 0.003, draw: 0.45, kick: 0.035 },
  { name: 'ピストル', mag: 12, cd: 0.25, rl: 0.9, pel: 1, spr: 0.003, dmg: 50, auto: false, rec: 0.007, draw: 0.3, kick: 0.06 },
  { name: 'ショットガン', mag: 6, cd: 0.8, rl: 2.2, pel: 8, spr: 0.16, dmg: 15, auto: false, rec: 0.018, draw: 0.6, kick: 0.14 },
  // Knife: fixed melee slot. mag is effectively infinite; HUD shows ∞.
  { name: 'ナイフ', mag: 999, cd: 0.45, rl: 0.01, pel: 1, spr: 0, dmg: 55, auto: false, rec: 0, draw: 0.25, kick: 0.05 },
];

export const HEADSHOT_MULTIPLIER = 3;
export const MAX_PLAYERS = 8;
