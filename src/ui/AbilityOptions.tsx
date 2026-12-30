import type { AbilityAction } from '../game/abilities';
import { availableAbilities, sourceName } from '../game/abilities';
import { MILITARY_BY_ID } from '../game/data';
import { TYPE_LABEL, effectiveCard } from '../game/combos';
import type { GameState } from '../game/types';

interface Props {
  G: GameState;
  playerID: string;
  onUse: (action: AbilityAction) => void;
  /** Classes do layout: linha da carta, imagem e grade de botões. */
  classes: { row: string; image?: string; options: string };
}

/** Lista, por carta e por origem, as habilidades ainda disponíveis no confronto. */
export default function AbilityOptions({ G, playerID, onUse, classes }: Props) {
  const slot = G.battlefield.find((s) => s.objectiveId === G.pendingConfront);
  if (!slot) return null;
  const { factionId } = G.players[playerID];
  const actions = availableAbilities(G, playerID, slot.objectiveId);
  const sources = [...new Set(actions.map((a) => a.source))];

  return slot.attachments.map((att, attIndex) => {
    const mine = actions.filter((a) => a.attIndex === attIndex);
    if (mine.length === 0) return null;
    const base = MILITARY_BY_ID[att.cardId];
    const card = effectiveCard(att)!;

    return (
      <div className={classes.row} key={attIndex}>
        <img src={base.image} alt={base.name} className={classes.image} draggable={false} />
        <div className={classes.options}>
          <span className="ability-source">
            Agora: {TYPE_LABEL[card.type]} {card.value}
          </span>
          {sources.map((source) => {
            const own = mine.filter((a) => a.source === source);
            if (own.length === 0) return null;
            const listed = own.filter((a) => a.kind === 'value' || a.kind === 'swap');
            const name = sourceName(source, factionId, slot.objectiveId);
            return (
              <div className="ability-group" key={source}>
                <span className="ability-source">{name}</span>
                {own.map((a) => {
                  if (a.kind === 'value' || a.kind === 'swap') return null;
                  const label = a.kind === 'plus' ? '+1' : a.kind === 'minus' ? '−1' : `→ ${TYPE_LABEL[a.type]}`;
                  return <button key={label} onClick={() => onUse(a)}>{label}</button>;
                })}
                {listed.length > 0 && (
                  <select
                    value=""
                    aria-label={name}
                    onChange={(e) => { if (e.target.value) onUse(listed[Number(e.target.value)]); }}
                  >
                    <option value="">{listed[0].kind === 'swap' ? '↻ Trocar por…' : '= Valor…'}</option>
                    {listed.map((a, i) => (
                      <option key={i} value={i}>
                        {a.kind === 'swap' ? MILITARY_BY_ID[a.cardId].name : a.kind === 'value' ? a.value : ''}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  });
}
