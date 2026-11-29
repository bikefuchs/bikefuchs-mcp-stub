import { B575_NO_OWN_MATH } from '../../app/lib/mcpServer';
// B-575: the goldens of the unchanged f2787be5 stub are carried through EXACTLY the documented B-575 text change
// (German headings / block + total wording, plus the model directive) — everything else must stay byte-identical.
export function b575Golden(g: { text: string; sc: Record<string, any> }, profile: 'claude' | 'openai') {
  let text = g.text
    .replace('## Cart Optimization (', '## Warenkorb-Optimierung (')
    .replace('### Optimal Shop Split', '### Optimale Shop-Aufteilung')
    .replace(/ — products ([\d.,]+[ \u00a0]€) \+ shipping ([\d.,]+[ \u00a0]€) =/g, ' — Artikel $1 + Versand $2 =')
    .replace('**Total cost: ', '**Gesamtkosten: ')
    .replace(/\(incl\. ([\d.,]+[ \u00a0]€) shipping\)/, '(inkl. $1 Versand)')
    .replace(/\*\(saves /, '*(spart ')
    .replace('vs. your selected shops', 'ggü. deinen gewählten Shops')
    .replace('vs. buying each item at its cheapest individual shop', 'ggü. dem Einzelkauf jedes Artikels beim jeweils günstigsten Shop');
  const i = text.search(/\n\n(⚠️ )?IMPORTANT/);
  text = text.slice(0, i) + '\n\n' + B575_NO_OWN_MATH + text.slice(i);
  const sc = JSON.parse(JSON.stringify(g.sc));
  if (profile === 'openai') sc.tell_user = `${sc.tell_user} ${B575_NO_OWN_MATH}`;
  return { text, sc };
}
