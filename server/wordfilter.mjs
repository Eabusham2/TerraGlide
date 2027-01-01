/**
 * What is not said in front of everybody.
 *
 * People of any age play here, strangers to each other, so swearing and slurs
 * are starred out of everything one player can show another: chat, whispers,
 * party chat, the names of waypoints and of guests. Starred rather than
 * refused - a whole line lost to one word only teaches people to dodge it.
 *
 * Words are looked for as people write them to get past a filter: 5h1t,
 * shiiiit, s.h.i.t and sh!t are all found. And not where they are part of
 * an innocent word: Scunthorpe, cockpit, assassin, grape, Essex and
 * shiitake pass. A word is matched from where a word begins, and only the
 * ones that are never part of anything else are looked for inside others.
 *
 * The list is written shifted thirteen letters along (rot13), so that the
 * words themselves are not in the source for anybody searching it.
 */

const unshift = (text) => text.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97));
const list = (text) => unshift(text).split(/\s+/).filter(Boolean);

/** Never part of an innocent word: found anywhere, inside another word too. */
const ANYWHERE = list(`
  shpx shxpx cuhpx avttre avttn snttbg ovgpu juber zbgureshpx
  phagf erneqgneq jrgonpx xvxrznfgre genaal genaavr pbpxfhpx
  oybjwbo unaqwbo qvyqb wvmm phzfubg chffvrf
`);

/** Whole words, with the endings English puts on them. */
const WORDS = list(`
  fuvg ohyyfuvg fuvggl fuvgurnq qvcfuvg ubefrfuvg nffubyr nefrubyr wnpxnff qhzonff onqnff nffjvcr nff nefr
  ovgpul phag gjng cevpx qvpx qvpxurnq pbpx chffl fyhg fxnax ubr
  snt qlxr uben ergneq ergneqrq fcnm fcnfgvp puvax tbbx xvxr fcvp qntb tlccb cnxv pbba qnexvr
  obyybpxf jnax jnaxre gbffre onfgneq cvff cvffrq
  cbea cbeab cbeauho uragnv obboof obbovrf gvgf gvggvrf cravf intvan cravfrf obare phz phzzvat phzf
  encr encvfg encrq zbyrfg zbyrfgre crqb crqbcuvyr crqbf anmv anmvf uvgyre
  xlf
`);

/** Whole phrases that wish somebody harm. */
const PHRASES = list('xvyyhefrys xvyylbhefrys xvyylbhefrysabj xvyylnfrys tbqvr unatlbhefrys');

const LOOKALIKE = {
  0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', 9: 'g', '@': 'a', $: 's', '!': 'i', '|': 'i', '+': 't', '€': 'e', '£': 'l',
};
/** What may come after one of WORDS and it is still that word. */
const ENDINGS = ['', 's', 'es', 'z', 'ed', 'er', 'ers', 'ing', 'in', 'y', 'ty', 'head', 'heads', 'face', 'hole', 'holes', 'ish'];
/** Everyday words that only look like one of WORDS with letters repeated or an ending on. */
const INNOCENT = new Set(['asses', 'assess', 'asset', 'dickens', 'dicky', 'hoed', 'hoer', 'hoers', 'hoes', 'hoeing', 'cocky', 'cocker', 'cooking', 'pricks', 'pricked', 'pricking', 'prickly',
  'hoe', 'spicy', 'spices', 'spiced', 'spicer', 'spics', 'twitty', 'pissarro', 'arsenal', 'titser', 'hore', 'pakis', 'coons', 'coonhound', 'cume', 'cumin', 'spasm', 'chinks', 'chink', 'tosser', 'tossers', 'snigger', 'sniggers', 'sniggered', 'sniggering']);

/** Runs of the same letter down to one: shiiit and shitt are shit. Applied to both sides. */
const squeeze = (text) => text.replace(/(.)\1+/g, '$1');

const wordSet = new Map();
for (const w of [...WORDS, ...ANYWHERE]) {
  for (const ending of ENDINGS) {
    const whole = w + ending;
    if (INNOCENT.has(whole)) continue;
    const key = squeeze(whole);
    if (!wordSet.has(key)) wordSet.set(key, new Set());
    wordSet.get(key).add(whole);
  }
}
/** The same, found anywhere: each letter at least as many times as the word has it. */
const inside = ANYWHERE.map((w) => new RegExp(w.replace(/(.)\1*/g, (run) => `${run[0]}{${run.length},}`)));
const phrases = new Set(PHRASES.map(squeeze));

/** The characters as the letters they stand for, each remembering where it was. */
function letters(text) {
  const out = [];
  let at = 0;
  for (const char of text) {
    const plain = char.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    let c = plain[0] ?? '';
    const isLetter = c >= 'a' && c <= 'z';
    if (!isLetter) c = LOOKALIKE[c] ?? '';
    out.push({ c, sure: isLetter, at, end: at + char.length });
    at += char.length;
  }
  return out;
}

/** Is this run of letters, as typed, one of the words? */
function isBad(word) {
  if (INNOCENT.has(word)) return false;
  const key = squeeze(word);
  const spelt = wordSet.get(key);
  // Repeats only count when there are more of them than the word itself has:
  // "as" is not a misspelling, and "coon" is not "con".
  if (spelt) for (const whole of spelt) if (atLeast(word, whole)) return true;
  return inside.some((bad) => bad.test(word));
}

/** Whether `word` has every run of letters `whole` has, each at least as long. */
function atLeast(word, whole) {
  const runs = (t) => t.match(/(.)\1*/g) ?? [];
  const a = runs(word);
  const b = runs(whole);
  return a.length === b.length && b.every((run, i) => a[i].length >= run.length);
}

/** The stretches of `text` to star out, as [from, to]. */
function found(text) {
  const all = letters(text);
  const spans = [];
  // Words: runs of letters and what stands in for them. A mark at the end of
  // a word is a mark ("shit!"), not its last letter, so both are looked at.
  const words = [];
  let run = [];
  const close = () => {
    if (run.length) words.push(run);
    run = [];
  };
  for (const l of all) {
    if (l.c) run.push(l);
    else close();
  }
  close();
  for (const word of words) {
    if (!word.some((l) => l.sure)) continue;
    let from = 0;
    let to = word.length;
    const bad = () => isBad(word.slice(from, to).map((l) => l.c).join(''));
    let hit = bad();
    while (!hit && to > from + 1 && !word[to - 1].sure) { to -= 1; hit = bad(); }
    while (!hit && from < to - 1 && !word[from].sure) { from += 1; hit = bad(); }
    if (!hit) continue;
    // No more of the marks round it than it needs.
    const still = (i, j) => isBad(word.slice(i, j).map((l) => l.c).join(''));
    while (to > from + 1 && !word[to - 1].sure && still(from, to - 1)) to -= 1;
    while (from < to - 1 && !word[from].sure && still(from + 1, to)) from += 1;
    spans.push([word[from].at, word[to - 1].end]);
  }
  // Spelt out with something between every letter: s h i t, f.u.c.k.
  let single = [];
  const spelt = () => {
    if (single.length >= 3) {
      const joined = single.map((w) => w[0].c).join('');
      for (let i = 0; i < single.length; i++) {
        for (let j = Math.min(single.length, i + 12); j >= i + 3; j--) {
          if (isBad(joined.slice(i, j))) {
            spans.push([single[i][0].at, single[j - 1][0].end]);
            i = j - 1;
            break;
          }
        }
      }
    }
    single = [];
  };
  let last = null;
  for (const word of words) {
    const near = last && text.slice(last[last.length - 1].end, word[0].at).length <= 2;
    if (!near) spelt();
    if (word.length === 1) single.push(word);
    else spelt();
    last = word;
  }
  spelt();
  // Phrases, over up to four words in a row.
  for (let i = 0; i < words.length; i++) {
    let joined = '';
    for (let j = i; j < Math.min(words.length, i + 4); j++) {
      joined += words[j].map((l) => l.c).join('');
      if (phrases.has(squeeze(joined))) spans.push([words[i][0].at, words[j][words[j].length - 1].end]);
    }
  }
  return spans;
}

/** `text` with the words starred out, everything else as it was. */
export function cleanText(text) {
  const line = String(text ?? '');
  const spans = found(line);
  if (!spans.length) return line;
  const out = [...line].reduce((acc, char) => {
    const at = acc.at;
    const hide = char.trim() && spans.some(([from, to]) => at >= from && at < to);
    acc.text += hide ? '*' : char;
    acc.at += char.length;
    return acc;
  }, { text: '', at: 0 });
  return out.text;
}

/** Would this name be starred out? A name is one word, and the words in it run together. */
export function isRudeName(name) {
  const text = String(name ?? '');
  if (found(text).length || found(text.replace(/_/g, ' ')).length) return true;
  // FastPrick, prick99: split where the capitals and digits are.
  const parts = text.replace(/^x+|x+$/gi, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[0-9]+/g, ' ');
  return parts !== text && found(parts).length > 0;
}
