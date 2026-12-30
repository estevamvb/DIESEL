import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'boardgame.io/client';
import { availableAbilities } from '../src/game/abilities';
import { createDiesel, isStuck, totalPlayers } from '../src/game/game';
import type { GameOptions, GameState } from '../src/game/types';

/** Gerador simples e reprodutível, para que uma falha possa ser repetida. */
function rng(seed: number) {
  let s = seed;
  return (n: number) => {
    s = (s * 48271) % 2147483647;
    return s % n;
  };
}

function countCards(G: GameState): string[] {
  return [
    ...G.militaryDeck, ...G.militaryDiscard, ...G.market,
    ...Object.values(G.players).flatMap((p) => p.hand),
    ...G.battlefield.flatMap((s) => s.attachments.map((a) => a.cardId)),
  ];
}

/** Joga uma partida inteira com escolhas aleatórias e devolve o estado final. */
function playGame(options: GameOptions, seed: number) {
  const pick = rng(seed);
  // Sem playerView, para poder conferir todas as cartas da mesa.
  const game = { ...createDiesel(options), playerView: undefined, seed };
  const client = Client<GameState>({ game, numPlayers: totalPlayers(options), debug: false });
  client.start();

  for (let step = 0; step < 5000; step++) {
    const { G, ctx } = client.getState()!;
    const cards = countCards(G);
    expect(cards).toHaveLength(40);
    expect(new Set(cards).size).toBe(40);
    if (ctx.gameover) return { G, winner: ctx.gameover.winner };

    const pid = ctx.currentPlayer;
    const me = G.players[pid];
    const m = client.moves;
    const before = client.getState()!._stateID;

    if (ctx.phase === 'play') {
      if (me.isAutoma) m.automaTurn();
      else if (G.hasAdvanced) {
        if (pick(2)) m.recruit('market', pick(G.market.length));
        else m.recruit('deck');
      } else if (isStuck(G, pid)) {
        m.drawPlayable();
        if (client.getState()!._stateID === before) m.skipAdvance();
      } else {
        const start = pick(100);
        const options_ = me.hand.flatMap((c) => G.battlefield.map((s) => [c, s.objectiveId]));
        for (let i = 0; i < options_.length && client.getState()!._stateID === before; i++) {
          m.advance(...options_[(start + i) % options_.length]);
        }
      }
    } else if (ctx.phase === 'reinforce') {
      if (me.isAutoma) m.automaReinforce();
      else {
        if (pick(2)) m.reinforceCard(me.hand[pick(me.hand.length)], pick(2) ? pick(G.market.length) : undefined);
        if (client.getState()!._stateID === before) m.passReinforce();
      }
    } else if (me.isAutoma) m.autoModify();
    else {
      // Usa habilidades enquanto houver e às vezes conclui antes.
      const actions = availableAbilities(G, pid, G.pendingConfront!);
      if (pick(4)) m.useAbility(actions[pick(actions.length)]);
      if (client.getState()!._stateID === before) m.passModify();
    }
    if (client.getState()!._stateID === before) {
      throw new Error(`Partida travada: fase ${ctx.phase}, jogador ${pid}, semente ${seed}, avançou=${G.hasAdvanced}, mão=${me.hand.length}, deck=${G.militaryDeck.length}, descarte=${G.militaryDiscard.length}`);
    }
  }
  throw new Error(`Partida não terminou (semente ${seed})`);
}

const base = { long: false, asymmetric: false, solo: false, automas: 0 };
const SCENARIOS: [string, GameOptions][] = [
  ['2 jogadores', { ...base, numPlayers: 2 }],
  ['3 jogadores, facções assimétricas', { ...base, numPlayers: 3, asymmetric: true }],
  ['4 jogadores, partida longa', { ...base, numPlayers: 4, long: true, asymmetric: true }],
  ['solo contra 1 Automa', { ...base, numPlayers: 1, solo: true, automas: 1 }],
  ['competitivo contra 3 Automas difíceis', {
    ...base, numPlayers: 1, solo: true, soloOnly: false, automas: 3, asymmetric: true, difficulty: 'hard',
  }],
];

describe('Partidas completas', () => {
  // As jogadas aleatórias incluem tentativas inválidas, que o motor registra no console.
  beforeAll(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

  it.each(SCENARIOS)('%s: 50 partidas terminam sem perder cartas', (_name, options) => {
    for (let seed = 1; seed <= 50; seed++) {
      const { G } = playGame(options, seed);
      const won = Object.values(G.players).flatMap((p) => p.objectivesWon);
      expect(won).toHaveLength(options.long ? 12 : 7);
    }
  }, 60_000);

  it('a reposição do reforço pode vir do Mercado', () => {
    const game = { ...createDiesel({ ...base, numPlayers: 2 }), playerView: undefined, seed: 1 };
    const setup = game.setup!;
    const forced = {
      ...game,
      setup: (...args: Parameters<typeof setup>) => {
        const G = setup(...args);
        const objectiveId = 'obj_03'; // Cidade Flutuante: sem restrição de tipo
        const all = countCards(G);
        G.players['0'].hand = all.splice(0, 3);
        G.players['1'].hand = all.splice(0, 3);
        G.market = all.splice(0, 3);
        const attachments = all.splice(0, 2).map((cardId, i) => ({
          playerId: '0', cardId, revealed: i === 0, valueMod: 0, typeOverride: null,
        }));
        G.battlefield[0] = { objectiveId, attachments };
        G.militaryDeck = all;
        return G;
      },
    };
    const client = Client<GameState>({ game: forced, numPlayers: 2, debug: false });
    client.start();
    client.moves.advance(client.getState()!.G.players['0'].hand[0], 'obj_03');
    client.moves.recruit('deck');
    const { G } = client.getState()!;
    expect(client.getState()!.ctx.phase).toBe('reinforce');
    const wanted = G.market[1];
    client.moves.reinforceCard(G.players['1'].hand[0], 1);
    const after = client.getState()!.G;
    expect(after.players['1'].hand).toContain(wanted);
    expect(after.players['1'].hand).toHaveLength(3);
    expect(after.market).toHaveLength(3);
  });
});
