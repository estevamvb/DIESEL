import { describe, expect, it } from 'vitest';
import { bestScoreFromCards, wrapValue } from '../src/game/combos';
import type { CardLike } from '../src/game/combos';
import { OBJECTIVE_BY_ID } from '../src/game/data';
import { availableAbilities, bestAbilities } from '../src/game/abilities';
import { rankPlayers } from '../src/game/game';
import type { GameState, MilitaryType } from '../src/game/types';

const TYPES: Record<string, MilitaryType> = {
  T: 'terrestre', A: 'aereo', M: 'maritimo', H: 'heroi',
};
/** "T9 A10" → cartas; mesma notação dos arquivos de imagem. */
const cards = (s: string): CardLike[] =>
  s.split(' ').map((c) => ({ type: TYPES[c[0]], value: Number(c.slice(1)) }));
const level = (s: string) => bestScoreFromCards(cards(s)).level;

describe('Tabela de Estratégia', () => {
  it.each([
    [1, 'T1 T5 A9'],
    [2, 'T8 A8 A3'],
    [3, 'T1 A5 M9'],
    [4, 'T1 T5 T9'],
    [5, 'T4 A5 A6'],
    [6, 'T7 A7 M7'],
    [7, 'H4 H5 H6'],
  ])('nível %i: %s', (expected, hand) => expect(level(hand)).toBe(expected));

  it('aceita sequências cíclicas', () => {
    expect(level('T9 A10 A1')).toBe(5);
    expect(level('T10 T1 T2')).toBe(7);
    expect(level('T8 A10 A1')).toBe(1);
  });

  it('dois pares somam nível 4 e são descritos como pares', () => {
    const s = bestScoreFromCards(cards('T8 A8 T3 A3'));
    expect(s.level).toBe(4);
    expect(s.description).toContain('par');
    expect(s.description).not.toContain('uniforme');
  });

  it('uma carta não compõe duas combinações', () => expect(level('T8 A8 M3')).toBe(3));
});

describe('Habilidades', () => {
  it('+1 no 10 vira 1 e -1 no 1 vira 10', () => {
    expect(wrapValue(10, 1)).toBe(1);
    expect(wrapValue(1, -1)).toBe(10);
    expect(wrapValue(5, 1)).toBe(6);
  });

  /** Confronto do jogador 0; por padrão, Nova América (bônus marítimo). */
  const confront = (
    objectiveId: string,
    cardIds: string[],
    extra: { won?: string[]; hand?: string[]; used?: string[]; asymmetric?: boolean } = {},
  ) => ({
    options: { asymmetric: extra.asymmetric ?? false },
    players: {
      '0': { factionId: 'nova_america', objectivesWon: extra.won ?? [], hand: extra.hand ?? [] },
    },
    abilitiesUsed: { '0': extra.used ?? [] },
    battlefield: [{
      objectiveId,
      attachments: cardIds.map((cardId) => ({
        playerId: '0', cardId, revealed: true, valueMod: 0, typeOverride: null,
      })),
    }],
  }) as unknown as GameState;
  const objective = (name: string) =>
    Object.values(OBJECTIVE_BY_ID).find((o) => o.name === name)!.id;
  const SUBMARINA = objective('Base Submarina');
  const DESERTO = objective('Base do Deserto');
  const MONTANHA = objective('Base da Montanha');
  const REATOR = objective('Ultra Reator');
  const ARMADURA = objective('Armadura Mecanizada');
  const CONTROLADOR = objective('Controlador Temporal');

  it('Base da Montanha muda o tipo do Herói, não o valor', () => {
    const actions = availableAbilities(confront(MONTANHA, ['H5']), '0', MONTANHA);
    expect(actions.map((a) => a.kind)).toEqual(['type', 'type', 'type']);
  });

  it('facção, objetivo disputado e conquistados são origens separadas', () => {
    const G = confront(SUBMARINA, ['M5', 'H2'], { won: [REATOR, ARMADURA], asymmetric: true });
    const sources = new Set(availableAbilities(G, '0', SUBMARINA).map((a) => a.source));
    expect(sources).toEqual(new Set(['faccao', 'disputado', REATOR, ARMADURA]));
  });

  it('cada origem vale uma vez por confronto', () => {
    const G = confront(SUBMARINA, ['M5'], { asymmetric: true, used: ['disputado'] });
    expect(availableAbilities(G, '0', SUBMARINA).every((a) => a.source === 'faccao')).toBe(true);
  });

  it('sem facções assimétricas, a facção não dá habilidade', () => {
    expect(availableAbilities(confront(DESERTO, ['M5']), '0', DESERTO)).toEqual([]);
  });

  it('a troca com a mão respeita a restrição do objetivo', () => {
    const G = confront(DESERTO, ['T5'], { won: [CONTROLADOR], hand: ['M3', 'A3'] });
    expect(availableAbilities(G, '0', DESERTO)).toEqual([
      { source: CONTROLADOR, attIndex: 0, kind: 'swap', cardId: 'A3' },
    ]);
  });

  it('o Autômato soma habilidades quando uma só não basta', () => {
    // M3 M5 M7 só vira a sequência M4 M5 M6 com as duas origens.
    const G = confront(SUBMARINA, ['M3', 'M5', 'M7'], { asymmetric: true });
    const path = bestAbilities(G, '0', SUBMARINA);
    expect(path.map((a) => a.source).sort()).toEqual(['disputado', 'faccao']);
  });

  it('o Autômato não gasta habilidades que não ajudam', () => {
    const G = confront(DESERTO, ['T8', 'T9', 'T10'], { won: [REATOR] });
    expect(bestAbilities(G, '0', DESERTO)).toEqual([]);
  });

  it('a busca do Autômato é rápida com todas as origens', () => {
    const G = confront(MONTANHA, ['H2', 'M5', 'T9', 'H7'], {
      won: [REATOR, ARMADURA, CONTROLADOR], hand: ['A1', 'A4', 'T3', 'M8'], asymmetric: true,
    });
    const t = performance.now();
    expect(bestAbilities(G, '0', MONTANHA).length).toBeGreaterThan(0);
    expect(performance.now() - t).toBeLessThan(1500);
  });
});

describe('Desempate final', () => {
  const player = (id: string, handLevel: number) =>
    ({ id, handLevel, objectivesWon: ['obj_01'] });

  it('nível da mão vem antes da distância', () => {
    const G = { firstPlayer: '0', players: { '0': player('0', 5), '1': player('1', 2) } };
    expect(rankPlayers(G as never)[0].playerId).toBe('0');
  });

  it('persistindo o empate, vence o mais distante do Primeiro Jogador', () => {
    const G = { firstPlayer: '0', players: { '0': player('0', 2), '1': player('1', 2), '2': player('2', 2) } };
    expect(rankPlayers(G as never)[0].playerId).toBe('2');
  });
});
