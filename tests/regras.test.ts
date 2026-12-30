import { describe, expect, it } from 'vitest';
import { bestScoreFromCards, wrapValue } from '../src/game/combos';
import type { CardLike } from '../src/game/combos';
import { OBJECTIVE_BY_ID } from '../src/game/data';
import { rankPlayers, validateModify, validateSetValue } from '../src/game/game';
import type { Attachment, GameState, MilitaryType } from '../src/game/types';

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

  const montanha = Object.values(OBJECTIVE_BY_ID).find((o) => o.name === 'Base da Montanha')!;
  const G = {
    options: { asymmetric: false },
    players: { '0': { objectivesWon: [] } },
  } as unknown as GameState;
  const att: Attachment = {
    playerId: '0', cardId: 'H5', revealed: true, valueMod: 0, typeOverride: null,
  };

  it('Base da Montanha muda o tipo do Herói, não o valor', () => {
    const slot = { objectiveId: montanha.id, attachments: [att] };
    expect(validateModify(G, '0', att, slot, 'type', 'aereo')).toBe(true);
    expect(validateSetValue(G, '0', att, slot, 9)).toBe(false);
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
