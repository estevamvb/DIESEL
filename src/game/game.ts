// src/game/game.ts
import type { Game } from 'boardgame.io';
import { INVALID_MOVE } from 'boardgame.io/core';
import type {
  Attachment,
  BattlefieldSlot,
  ConfrontResult,
  GameOptions,
  GameState,
  PlayerState,
} from './types';
import {
  FACTIONS,
  MILITARY_CARDS,
  OBJECTIVE_BY_ID,
  OBJECTIVE_CARDS,
} from './data';
import {
  handStrategyLevel,
  scoreAttachments,
} from './combos';
import {
  HAND_SIZE,
  conflictThreshold,
  isCardForbidden,
  handSizeFor,
  isStuck,
} from './rules';
import { applyAbility, availableAbilities, bestAbilities } from './abilities';
import type { AbilityAction } from './abilities';
import { pickMarketCardIndex, shouldReinforce } from './automa';

export {
  HAND_SIZE,
  objectiveEffects,
  conflictThreshold,
  isCardForbidden,
  handSizeFor,
  isStuck,
} from './rules';

const BATTLEFIELD_SIZE = 3;
const MARKET_SIZE = 3;
const OBJECTIVE_DECK_SIZE = 7;

type Rng = { Shuffle: <T>(deck: T[]) => T[]; Number: () => number };

export function totalPlayers(o: GameOptions): number {
  return o.solo ? 1 + o.automas : o.numPlayers;
}

function shuffle<T>(arr: T[], random: Rng): T[] {
  return random.Shuffle([...arr]);
}

/** Recalcula `handLevel` sempre que a mão muda. */
function refreshHandLevel(G: GameState, pid: string) {
  const p = G.players[pid];
  if (!p) return;
  p.handLevel = handStrategyLevel(p.hand);
}

function setupPlayers(numPlayers: number, solo: boolean, random: Rng): Record<string, PlayerState> {
  const shuffled = shuffle(FACTIONS, random);
  const players: Record<string, PlayerState> = {};
  for (let i = 0; i < numPlayers; i++) {
    players[String(i)] = {
      id: String(i),
      factionId: shuffled[i]?.id ?? 'nova_america',
      hand: [],
      objectivesWon: [],
      isAutoma: solo && i > 0,
      handLevel: 0,
    };
  }
  return players;
}

function drawFromDeck(G: GameState, random: Rng): string | undefined {
  if (G.militaryDeck.length === 0 && G.militaryDiscard.length > 0) {
    G.militaryDeck = shuffle(G.militaryDiscard, random);
    G.militaryDiscard = [];
  }
  return G.militaryDeck.shift();
}

function pendingSlot(G: GameState): BattlefieldSlot | undefined {
  return G.battlefield.find((s) => s.objectiveId === G.pendingConfront);
}

/* ------------------------------------------------------------------ */
/* Elegibilidade para a fase de modificação                            */
/* ------------------------------------------------------------------ */

/** Usa a habilidade e marca sua origem como gasta neste confronto. */
function spendAbility(G: GameState, pid: string, slot: BattlefieldSlot, action: AbilityAction) {
  const me = G.players[pid];
  me.hand = applyAbility(slot.attachments[action.attIndex], me.hand, action);
  (G.abilitiesUsed[pid] ??= []).push(action.source);
  refreshHandLevel(G, pid);
}

function eligibleModifiers(G: GameState): string[] {
  if (!G.pendingConfront) return [];
  const slot = pendingSlot(G);
  if (!slot) return [];
  const n = Object.keys(G.players).length;
  const start = Number(G.confrontTriggeredBy) + 1;
  const result: string[] = [];
  for (let k = 0; k < n; k++) {
    const pid = String((start + k) % n);
    if (availableAbilities(G, pid, slot.objectiveId).length > 0) result.push(pid);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Resolução do confronto                                              */
/* ------------------------------------------------------------------ */

function fixAutomaSlots(G: GameState, removedIdx: number) {
  for (const pid of Object.keys(G.automaSlot)) {
    const cur = G.automaSlot[pid];
    if (cur > removedIdx) G.automaSlot[pid] = cur - 1;
    else if (cur === removedIdx) G.automaSlot[pid] = Math.min(removedIdx, Math.max(G.battlefield.length - 1, 0));
  }
}

export function totalPV(G: Pick<GameState, 'players'>, pid: string): number {
  return G.players[pid].objectivesWon.reduce((sum, objId) => sum + (OBJECTIVE_BY_ID[objId]?.pv ?? 0), 0);
}

export interface Standing {
  playerId: string;
  pv: number;
  objectives: number;
  handLevel: number;
}

/**
 * Classificação por PV; desempates (manual 3.0):
 *   1º — maior nível de estratégia entre as cartas da mão (`handLevel`)
 *   2º — jogador mais distante do Primeiro Jogador no sentido horário
 */
export function rankPlayers(
  G: Pick<GameState, 'players' | 'firstPlayer'>,
  pool?: string[],
): Standing[] {
  const n = Object.keys(G.players).length;
  const distance = (pid: string) => (Number(pid) - Number(G.firstPlayer) + n) % n;
  return (pool ?? Object.keys(G.players))
    .map((playerId) => ({
      playerId,
      pv: totalPV(G, playerId),
      objectives: G.players[playerId].objectivesWon.length,
      handLevel: G.players[playerId].handLevel ?? 0,
    }))
    .sort((a, b) => {
      if (b.pv !== a.pv) return b.pv - a.pv;
      if (b.handLevel !== a.handLevel) return b.handLevel - a.handLevel;
      return distance(b.playerId) - distance(a.playerId);
    });
}

export function remainingObjectives(G: Pick<GameState, 'objectiveDeck' | 'battlefield'>): number {
  return G.objectiveDeck.length + G.battlefield.length;
}

function checkSupremacy(G: GameState) {
  if (remainingObjectives(G) > 0) return;

  G.gameOver = true;

  const soloVictoryRule = G.options.solo && (G.options.soloOnly ?? true);
  if (soloVictoryRule) {
    const humanWon = G.players['0'].objectivesWon.length >= G.totalObjectives;
    G.winnerId = humanWon ? '0' : null;
    return;
  }

  G.winnerId = rankPlayers(G)[0].playerId;
}

function resolveConfront(G: GameState, numPlayers: number) {
  const triggerer = G.confrontTriggeredBy;
  const slotIdx = G.battlefield.findIndex((s) => s.objectiveId === G.pendingConfront);

  const clearConfrontState = () => {
    G.pendingConfront = null;
    G.confrontTriggeredBy = null;
    G.reinforcePassed = [];
    G.modifyQueue = [];
    G.modifyDone = [];
    G.abilitiesUsed = {};
    G.hasAdvanced = false;
  };

  if (slotIdx < 0) { clearConfrontState(); return; }

  const slot = G.battlefield[slotIdx];
  const byPlayer: Record<string, Attachment[]> = {};
  for (const att of slot.attachments) (byPlayer[att.playerId] ??= []).push(att);

  const participants = Object.keys(byPlayer).map((playerId) => {
    const s = scoreAttachments(byPlayer[playerId]);
    return { playerId, level: s.level, totalValue: s.totalValue, description: s.description };
  });

  participants.sort((a, b) => {
    if (b.level !== a.level) return b.level - a.level;
    if (b.totalValue !== a.totalValue) return b.totalValue - a.totalValue;
    const da = (Number(a.playerId) - Number(G.firstPlayer) + numPlayers) % numPlayers;
    const db = (Number(b.playerId) - Number(G.firstPlayer) + numPlayers) % numPlayers;
    return db - da;
  });

  const winner = participants[0];
  if (winner) G.players[winner.playerId].objectivesWon.push(slot.objectiveId);

  G.militaryDiscard.push(...slot.attachments.map((a) => a.cardId));

  const objectiveId = slot.objectiveId;
  const nextObj = G.objectiveDeck.shift();
  if (nextObj) G.battlefield[slotIdx] = { objectiveId: nextObj, attachments: [] };
  else { G.battlefield.splice(slotIdx, 1); fixAutomaSlots(G, slotIdx); }

  checkSupremacy(G);

  const result: ConfrontResult = {
    objectiveId, winnerId: winner?.playerId ?? '', participants,
  };
  G.lastConfront = result;

  if (triggerer !== null) G.resumeFrom = String((Number(triggerer) + 1) % numPlayers);
  clearConfrontState();
}

/* ------------------------------------------------------------------ */
/* Automa: busca de carta no mercado ou deck                           */
/* ------------------------------------------------------------------ */

function automaFindCard(
  G: GameState,
  pid: string,
  slot: BattlefieldSlot,
  random: Rng,
): string | undefined {
  const idx = pickMarketCardIndex(G, pid, slot, random);
  if (idx !== undefined) {
    const [card] = G.market.splice(idx, 1);
    const next = drawFromDeck(G, random);
    if (next) G.market.push(next);
    return card;
  }
  for (let attempt = 0; attempt < 30; attempt++) {
    const c = drawFromDeck(G, random);
    if (!c) return undefined;
    if (!isCardForbidden(c, slot.objectiveId)) return c;
    G.militaryDiscard.push(c);
  }
  return undefined;
}

/**
 * Implementa a regra do manual 3.0: compra do topo do deck até obter uma
 * carta jogável. Cartas não jogáveis sacadas nesse processo vão para o
 * descarte. Retorna `true` se encontrou uma carta jogável.
 *
 * A carta encontrada é adicionada à mão (que passa a ter 4 cartas
 * temporariamente). Após o Avanço, a mão volta naturalmente a 3.
 */
function drawPlayableIntoHand(
  G: GameState,
  pid: string,
  random: Rng,
): boolean {
  const me = G.players[pid];
  if (!me) return false;

  const handSize = handSizeFor(G, pid);
  if (me.hand.length >= handSize + 1) return false;

  const canPlay = (cardId: string): boolean => {
    for (const slot of G.battlefield) {
      const mine = slot.attachments.filter((a) => a.playerId === pid).length;
      const thr = conflictThreshold(slot.objectiveId);
      if (mine >= thr) continue;
      if (isCardForbidden(cardId, slot.objectiveId)) continue;
      return true;
    }
    return false;
  };

  for (let attempt = 0; attempt < 40; attempt++) {
    const card = drawFromDeck(G, random);
    if (!card) return false;
    if (canPlay(card)) {
      me.hand.push(card);
      refreshHandLevel(G, pid);
      return true;
    }
    G.militaryDiscard.push(card);
  }
  return false;
}

/**
 * Sem espaço na mão não há Recrutamento: o turno segue adiante. Acontece após
 * um Impedimento, em que o jogador mantém a mão e joga a carta extra sacada.
 */
function endTurnIfHandFull(
  G: GameState,
  pid: string,
  events: { endTurn: () => void; setPhase: (phase: string) => void },
) {
  if (G.players[pid].hand.length < handSizeFor(G, pid)) return;
  if (G.pendingConfront) events.setPhase('reinforce');
  else events.endTurn();
}

/* ------------------------------------------------------------------ */
/* Jogo                                                                */
/* ------------------------------------------------------------------ */

export function createDiesel(options: GameOptions): Game<GameState> {
  return {
    name: 'diesel',

    setup: ({ ctx, random }): GameState => {
      const players = setupPlayers(ctx.numPlayers, options.solo, random);
      const militaryDeck = shuffle(MILITARY_CARDS.map((c) => c.id), random);
      const objectiveCount = options.long ? OBJECTIVE_CARDS.length : OBJECTIVE_DECK_SIZE;
      const objectiveDeck = shuffle(OBJECTIVE_CARDS.map((c) => c.id), random).slice(0, objectiveCount);
      const battlefield = objectiveDeck.splice(0, BATTLEFIELD_SIZE).map((objectiveId) => ({ objectiveId, attachments: [] }));
      const market = militaryDeck.splice(0, MARKET_SIZE);
      for (const pid of Object.keys(players)) players[pid].hand = militaryDeck.splice(0, HAND_SIZE);
      for (const pid of Object.keys(players)) players[pid].handLevel = handStrategyLevel(players[pid].hand);
      const automaSlot: Record<string, number> = {};
      for (const pid of Object.keys(players)) {
        if (players[pid].isAutoma) automaSlot[pid] = Math.floor(random.Number() * BATTLEFIELD_SIZE);
      }
      return {
        options, totalObjectives: objectiveCount, players,
        militaryDeck, militaryDiscard: [], market, objectiveDeck, battlefield,
        firstPlayer: '0', automaSlot, hasAdvanced: false,
        pendingConfront: null, confrontTriggeredBy: null,
        reinforcePassed: [], modifyQueue: [], modifyDone: [], abilitiesUsed: {},
        resumeFrom: null, lastConfront: null, gameOver: false, winnerId: null,
      };
    },

    phases: {
      play: {
        start: true,
        next: 'reinforce',
        turn: {
          order: {
            first: ({ G }) => (G.resumeFrom !== null ? Number(G.resumeFrom) : 0),
            next: ({ ctx }) => (ctx.playOrderPos + 1) % ctx.numPlayers,
          },
          onBegin: ({ G }) => { G.hasAdvanced = false; },
        },
        moves: {
          advance: {
            client: false,
            move: ({ G, ctx, events }, cardId: string, objectiveId: string) => {
              const pid = ctx.currentPlayer;
              if (G.hasAdvanced || G.pendingConfront) return INVALID_MOVE;
              const me = G.players[pid];
              if (!me || me.isAutoma || !me.hand.includes(cardId)) return INVALID_MOVE;

              const slot = G.battlefield.find((s) => s.objectiveId === objectiveId);
              if (!slot) return INVALID_MOVE;
              if (isCardForbidden(cardId, objectiveId)) return INVALID_MOVE;

              const mine = slot.attachments.filter((a) => a.playerId === pid).length;
              const threshold = conflictThreshold(objectiveId);
              if (mine >= threshold) return INVALID_MOVE;

              slot.attachments.push({
                playerId: pid, cardId, revealed: mine === 0, valueMod: 0, typeOverride: null,
              });
              me.hand = me.hand.filter((id) => id !== cardId);
              refreshHandLevel(G, pid);
              G.hasAdvanced = true;

              if (mine + 1 === threshold) {
                G.pendingConfront = objectiveId;
                G.confrontTriggeredBy = pid;
                G.reinforcePassed = [];
              }
              endTurnIfHandFull(G, pid, events);
            },
          },

          /** Manual 3.0 — "ficar sem jogada": compra do deck até achar jogável. */
          drawPlayable: {
            client: false,
            move: ({ G, ctx, random }) => {
              const pid = ctx.currentPlayer;
              if (G.hasAdvanced || G.pendingConfront) return INVALID_MOVE;
              const me = G.players[pid];
              if (!me || me.isAutoma) return INVALID_MOVE;
              if (!isStuck(G, pid)) return INVALID_MOVE; // só quando realmente travado
              if (!drawPlayableIntoHand(G, pid, random)) return INVALID_MOVE;
            },
          },

          /**
           * Válvula de escape: se o jogador ficou travado E não há carta
           * jogável no deck, o Avanço é pulado (o turno segue para o
           * Recrutamento). Não é uma regra do manual — é uma proteção
           * contra deadlock. Só permitido quando realmente não há jogada.
           */
          skipAdvance: {
            client: false,
            move: ({ G, ctx, events }) => {
              const pid = ctx.currentPlayer;
              if (G.hasAdvanced || G.pendingConfront) return INVALID_MOVE;
              const me = G.players[pid];
              if (!me || me.isAutoma) return INVALID_MOVE;
              if (!isStuck(G, pid)) return INVALID_MOVE;
              // deck vazio ou nenhuma carta jogável → pula
              G.hasAdvanced = true;
              endTurnIfHandFull(G, pid, events);
            },
          },

          recruit: {
            client: false,
            move: ({ G, ctx, events, random }, source: 'market' | 'deck', marketIndex?: number) => {
              if (!G.hasAdvanced) return INVALID_MOVE;
              const pid = ctx.currentPlayer;
              const me = G.players[pid];
              const maxHand = handSizeFor(G, pid);
              if (!me || me.isAutoma || me.hand.length >= maxHand) return INVALID_MOVE;

              const nothingToDraw = G.market.length === 0 && G.militaryDeck.length === 0 && G.militaryDiscard.length === 0;
              if (!nothingToDraw) {
                if (source === 'market') {
                  if (typeof marketIndex !== 'number' || marketIndex < 0 || marketIndex >= G.market.length) return INVALID_MOVE;
                  const [card] = G.market.splice(marketIndex, 1);
                  me.hand.push(card);
                  const next = drawFromDeck(G, random);
                  if (next) G.market.push(next);
                } else {
                  const next = drawFromDeck(G, random);
                  if (!next) return INVALID_MOVE;
                  me.hand.push(next);
                }
                refreshHandLevel(G, pid);
              }

              if (G.pendingConfront) events.setPhase('reinforce');
              else events.endTurn();
            },
          },

          automaTurn: {
            client: false,
            move: ({ G, ctx, events, random }) => {
              const pid = ctx.currentPlayer;
              const me = G.players[pid];
              if (!me || !me.isAutoma || G.pendingConfront) return INVALID_MOVE;

              // Manual 3.0: automa compra do deck até obter carta jogável
              // quando não tem nenhuma em mão (na prática, ele sempre
              // "compra" para a mão no turno; usamos o mesmo helper).
              if (isStuck(G, pid)) {
                drawPlayableIntoHand(G, pid, random);
              }

              const slot = G.battlefield[G.automaSlot[pid]] ?? G.battlefield[0];
              if (!slot) { events.endTurn(); return; }

              const threshold = conflictThreshold(slot.objectiveId);
              const mine = slot.attachments.filter((a) => a.playerId === pid).length;
              if (mine >= threshold) { events.endTurn(); return; }

              const card = automaFindCard(G, pid, slot, random);
              if (!card) { events.endTurn(); return; }

              slot.attachments.push({
                playerId: pid, cardId: card, revealed: true, valueMod: 0, typeOverride: null,
              });

              if (mine + 1 === threshold) {
                G.pendingConfront = slot.objectiveId;
                G.confrontTriggeredBy = pid;
                G.reinforcePassed = [];
                events.setPhase('reinforce');
              } else {
                events.endTurn();
              }
            },
          },
        },
      },

      reinforce: {
        next: 'play',
        turn: {
          order: {
            first: ({ G, ctx }) => (Number(G.confrontTriggeredBy) + 1) % ctx.numPlayers,
            next: ({ G, ctx }) => {
              let n = (ctx.playOrderPos + 1) % ctx.numPlayers;
              if (String(ctx.playOrder[n]) === G.confrontTriggeredBy) n = (n + 1) % ctx.numPlayers;
              return n;
            },
          },
          minMoves: 1,
          maxMoves: 1,
        },
        moves: {
          reinforceCard: {
            client: false,
            move: ({ G, ctx, random }, cardId: string, marketIndex?: number) => {
              const pid = ctx.currentPlayer;
              if (!G.pendingConfront) return INVALID_MOVE;
              if (pid === G.confrontTriggeredBy) return INVALID_MOVE;
              if (G.reinforcePassed.includes(pid)) return INVALID_MOVE;

              const me = G.players[pid];
              if (!me || me.isAutoma || !me.hand.includes(cardId)) return INVALID_MOVE;

              const slot = pendingSlot(G);
              if (!slot) return INVALID_MOVE;
              if (isCardForbidden(cardId, slot.objectiveId)) return INVALID_MOVE;
              if (marketIndex !== undefined && !G.market[marketIndex]) return INVALID_MOVE;

              slot.attachments.push({
                playerId: pid, cardId, revealed: false, valueMod: 0, typeOverride: null,
              });
              me.hand = me.hand.filter((id) => id !== cardId);
              refreshHandLevel(G, pid);

              // Reposição: carta escolhida no Mercado ou, por padrão, topo do deck.
              if (marketIndex !== undefined) {
                const [card] = G.market.splice(marketIndex, 1);
                me.hand.push(card);
                const next = drawFromDeck(G, random);
                if (next) G.market.push(next);
              }
              const maxHand = handSizeFor(G, pid);
              while (me.hand.length < maxHand) {
                const next = drawFromDeck(G, random);
                if (!next) break;
                me.hand.push(next);
              }
              refreshHandLevel(G, pid);
              G.reinforcePassed.push(pid);
            },
          },

          passReinforce: {
            client: false,
            move: ({ G, ctx }) => {
              const pid = ctx.currentPlayer;
              if (!G.pendingConfront) return INVALID_MOVE;
              if (pid === G.confrontTriggeredBy) return INVALID_MOVE;
              if (G.reinforcePassed.includes(pid)) return INVALID_MOVE;
              G.reinforcePassed.push(pid);
            },
          },

          automaReinforce: {
            client: false,
            move: ({ G, ctx, random }) => {
              const pid = ctx.currentPlayer;
              const me = G.players[pid];
              if (!me?.isAutoma) return INVALID_MOVE;
              if (!G.pendingConfront) return INVALID_MOVE;
              if (pid === G.confrontTriggeredBy) return INVALID_MOVE;
              if (G.reinforcePassed.includes(pid)) return INVALID_MOVE;

              const slot = pendingSlot(G);
              if (!slot) return INVALID_MOVE;

              const idx = shouldReinforce(G, pid, slot);
              if (idx === undefined) {
                G.reinforcePassed.push(pid);
                return;
              }

              const [cardId] = G.market.splice(idx, 1);
              const next = drawFromDeck(G, random);
              if (next) G.market.push(next);

              slot.attachments.push({
                playerId: pid, cardId, revealed: false, valueMod: 0, typeOverride: null,
              });
              G.reinforcePassed.push(pid);
            },
          },
        },

        endIf: ({ G, ctx }) => {
          if (G.reinforcePassed.length < ctx.numPlayers - 1) return false;
          return { next: eligibleModifiers(G).length > 0 ? 'modify' : 'play' };
        },

        onEnd: ({ G, ctx }) => {
          const queue = eligibleModifiers(G);
          if (queue.length > 0) {
            const slot = pendingSlot(G);
            slot?.attachments.forEach((a) => { a.revealed = true; });
            G.modifyQueue = queue;
            G.modifyDone = [];
            G.abilitiesUsed = {};
          } else {
            resolveConfront(G, ctx.numPlayers);
          }
        },
      },

      modify: {
        next: 'play',
        turn: {
          order: {
            first: ({ G }) => Number(G.modifyQueue[0]),
            next: ({ G }) => Number(G.modifyQueue[G.modifyDone.length] ?? G.modifyQueue[0]),
          },
          // O jogador pode usar várias habilidades antes de concluir.
          endIf: ({ G, ctx }) => G.modifyDone.includes(ctx.currentPlayer),
        },
        moves: {
          useAbility: {
            client: false,
            move: ({ G, ctx }, action: AbilityAction) => {
              const pid = ctx.currentPlayer;
              const slot = pendingSlot(G);
              if (!slot || !action || G.players[pid].isAutoma) return INVALID_MOVE;
              if (!G.modifyQueue.includes(pid) || G.modifyDone.includes(pid)) return INVALID_MOVE;

              const same = (a: AbilityAction) =>
                Object.entries(a).every(([k, v]) => action[k as keyof AbilityAction] === v);
              const allowed = availableAbilities(G, pid, slot.objectiveId).find(same);
              if (!allowed) return INVALID_MOVE;

              spendAbility(G, pid, slot, allowed);
              if (availableAbilities(G, pid, slot.objectiveId).length === 0) G.modifyDone.push(pid);
            },
          },

          passModify: {
            client: false,
            move: ({ G, ctx }) => {
              const pid = ctx.currentPlayer;
              if (!G.pendingConfront) return INVALID_MOVE;
              if (!G.modifyQueue.includes(pid)) return INVALID_MOVE;
              if (G.modifyDone.includes(pid)) return INVALID_MOVE;
              G.modifyDone.push(pid);
            },
          },

          autoModify: {
            client: false,
            move: ({ G, ctx }) => {
              const pid = ctx.currentPlayer;
              if (!G.pendingConfront) return INVALID_MOVE;
              if (!G.players[pid].isAutoma) return INVALID_MOVE;
              if (!G.modifyQueue.includes(pid)) return INVALID_MOVE;
              if (G.modifyDone.includes(pid)) return INVALID_MOVE;

              const slot = pendingSlot(G);
              if (!slot) return INVALID_MOVE;
              for (const action of bestAbilities(G, pid, slot.objectiveId)) {
                spendAbility(G, pid, slot, action);
              }
              G.modifyDone.push(pid);
            },
          },
        },

        endIf: ({ G }) => G.modifyDone.length >= G.modifyQueue.length,

        onEnd: ({ G, ctx }) => { resolveConfront(G, ctx.numPlayers); },
      },
    },

    endIf: ({ G }) => (G.gameOver ? { winner: G.winnerId ?? undefined } : undefined),

    playerView: ({ G, playerID }) => {
      const players: Record<string, PlayerState> = {};
      for (const [pid, p] of Object.entries(G.players)) {
        players[pid] = { ...p, hand: pid === playerID ? p.hand : [] };
      }
      const battlefield = G.battlefield.map((slot) => ({
        ...slot,
        attachments: slot.attachments.map((a) =>
          a.revealed || a.playerId === playerID ? a : { ...a, cardId: '' },
        ),
      }));
      return {
        ...G, players, battlefield,
        militaryDeck: G.militaryDeck.map(() => ''),
        objectiveDeck: G.objectiveDeck.map(() => ''),
      };
    },
  };
}