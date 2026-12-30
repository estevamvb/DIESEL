// src/game/abilities.ts
import type { Attachment, GameState, MilitaryType, ObjectiveEffect } from './types';
import type { CombatScore } from './combos';
import { FACTION_BY_ID, MILITARY_BY_ID, OBJECTIVE_BY_ID } from './data';
import {
  MAX_VALUE,
  MILITARY_TYPES,
  MIN_VALUE,
  compareScore,
  effectiveCard,
  scoreAttachments,
  wrapValue,
} from './combos';
import { isCardForbidden, objectiveEffects } from './rules';

/**
 * Origem de uma habilidade: a facção, o objetivo disputado ou o id de um
 * objetivo conquistado. As origens se somam (manual 3.0), e cada uma pode ser
 * usada uma vez por confronto.
 */
export type AbilitySource = 'faccao' | 'disputado' | string;

export type AbilityAction = {
  source: AbilitySource;
  /** Posição da carta na lista de cartas anexadas recebida. */
  attIndex: number;
} & (
  | { kind: 'plus' }
  | { kind: 'minus' }
  | { kind: 'type'; type: MilitaryType }
  | { kind: 'value'; value: number }
  | { kind: 'swap'; cardId: string }
);

/** Tudo o que define quais habilidades um jogador tem em um confronto. */
interface Situation {
  factionType: MilitaryType | null;
  objectiveId: string;
  won: string[];
  attachments: Attachment[];
  hand: string[];
  used: AbilitySource[];
}

export function sourceName(source: AbilitySource, factionId: string, objectiveId: string): string {
  if (source === 'faccao') return FACTION_BY_ID[factionId].name;
  return OBJECTIVE_BY_ID[source === 'disputado' ? objectiveId : source].name;
}

function effectActions(
  effect: ObjectiveEffect,
  att: Attachment,
  s: Situation,
): ({ kind: 'plus' | 'minus' } | { kind: 'type'; type: MilitaryType }
  | { kind: 'value'; value: number } | { kind: 'swap'; cardId: string })[] {
  const card = effectiveCard(att);
  if (!card) return [];
  const otherTypes = MILITARY_TYPES
    .filter((type) => type !== card.type)
    .map((type) => ({ kind: 'type' as const, type }));

  switch (effect.kind) {
    case 'valueAdjust':
      return card.type === effect.type ? [{ kind: 'plus' }, { kind: 'minus' }] : [];
    case 'typeChange':
      return card.type === effect.type && card.value <= (effect.maxValue ?? MAX_VALUE)
        ? otherTypes : [];
    case 'postTypeChangeOwn':
      return otherTypes;
    case 'anyValue':
    case 'postAnyValue': {
      if (card.type !== effect.type) return [];
      const values = Array.from({ length: MAX_VALUE }, (_, i) => MIN_VALUE + i);
      return values.filter((v) => v !== card.value).map((value) => ({ kind: 'value', value }));
    }
    case 'postSwapWithHand':
      return s.hand
        .filter((cardId) => !isCardForbidden(cardId, s.objectiveId))
        .map((cardId) => ({ kind: 'swap', cardId }));
    default:
      return [];
  }
}

const isConquered = (e: ObjectiveEffect) => e.kind.startsWith('post');

function actionsFor(s: Situation, pid: string): AbilityAction[] {
  const sources: { source: AbilitySource; effects: ObjectiveEffect[] }[] = [];
  if (s.factionType) {
    sources.push({
      source: 'faccao',
      effects: [
        { kind: 'valueAdjust', type: s.factionType },
        { kind: 'typeChange', type: s.factionType },
      ],
    });
  }
  sources.push({
    source: 'disputado',
    effects: objectiveEffects(s.objectiveId).filter((e) => !isConquered(e)),
  });
  for (const id of s.won) {
    sources.push({ source: id, effects: objectiveEffects(id).filter(isConquered) });
  }

  return sources
    .filter(({ source }) => !s.used.includes(source))
    .flatMap(({ source, effects }) =>
      s.attachments.flatMap((att, attIndex) =>
        att.playerId !== pid ? [] : effects.flatMap((effect) =>
          effectActions(effect, att, s).map((a) => ({ ...a, source, attIndex })),
        ),
      ),
    );
}

function situationOf(G: GameState, pid: string, objectiveId: string): Situation {
  const me = G.players[pid];
  const slot = G.battlefield.find((s) => s.objectiveId === objectiveId);
  return {
    factionType: G.options.asymmetric ? FACTION_BY_ID[me.factionId].bonusType : null,
    objectiveId,
    won: [...me.objectivesWon],
    attachments: (slot?.attachments ?? []).map((a) => ({ ...a })),
    hand: [...me.hand],
    used: [...(G.abilitiesUsed[pid] ?? [])],
  };
}

/** Habilidades que o jogador ainda pode usar no confronto daquele objetivo. */
export function availableAbilities(G: GameState, pid: string, objectiveId: string): AbilityAction[] {
  return actionsFor(situationOf(G, pid, objectiveId), pid);
}

/** Aplica a habilidade à carta e devolve a mão resultante. */
export function applyAbility(att: Attachment, hand: string[], action: AbilityAction): string[] {
  const base = MILITARY_BY_ID[att.cardId].value;
  switch (action.kind) {
    case 'plus':
    case 'minus':
      att.valueMod = wrapValue(base + att.valueMod, action.kind === 'plus' ? 1 : -1) - base;
      return hand;
    case 'type':
      att.typeOverride = action.type;
      return hand;
    case 'value':
      att.valueMod = action.value - base;
      return hand;
    case 'swap': {
      const newHand = [...hand.filter((id) => id !== action.cardId), att.cardId];
      att.cardId = action.cardId;
      att.valueMod = 0;
      att.typeOverride = null;
      return newHand;
    }
  }
}

/** Estados mantidos por rodada da busca; limita o tempo quando há muitas origens. */
const SEARCH_WIDTH = 150;

/** Melhor sequência de habilidades para o Autômato (vazia se nada ajuda). */
export function bestAbilities(G: GameState, pid: string, objectiveId: string): AbilityAction[] {
  type Node = { s: Situation; score: CombatScore; path: AbilityAction[] };
  const scoreOf = (s: Situation) =>
    scoreAttachments(s.attachments.filter((a) => a.playerId === pid));

  const start = situationOf(G, pid, objectiveId);
  let best: Node = { s: start, score: scoreOf(start), path: [] };
  let level: Node[] = [best];

  while (level.length > 0) {
    const next = new Map<string, Node>();
    for (const node of level) {
      for (const action of actionsFor(node.s, pid)) {
        const attachments = [...node.s.attachments];
        const att = { ...attachments[action.attIndex] };
        attachments[action.attIndex] = att;
        const hand = applyAbility(att, node.s.hand, action);
        const s = { ...node.s, attachments, hand, used: [...node.s.used, action.source] };
        const key = JSON.stringify([
          attachments.map((a) => [a.cardId, a.valueMod, a.typeOverride]), [...s.used].sort(),
        ]);
        if (!next.has(key)) next.set(key, { s, score: scoreOf(s), path: [...node.path, action] });
      }
    }
    level = [...next.values()]
      .sort((a, b) => compareScore(b.score, a.score))
      .slice(0, SEARCH_WIDTH);
    if (level[0] && compareScore(level[0].score, best.score) > 0) best = level[0];
  }
  return best.path;
}
