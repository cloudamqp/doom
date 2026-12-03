// Classic bot names, for the bots that join a bot's game, see --bots in
// bin/bot.js: the bots of Quake III Arena and of Unreal Tournament.

export const NAMES = {
  quake: ["Sarge", "Visor", "Anarki", "Klesk", "Grunt", "Hunter", "Major", "Doom", "Xaero", "Orbb", "Ranger", "Razor", "Slash", "Uriel", "Bitterman", "Sorlag"],
  unreal: ["Malcolm", "Brock", "Xan", "Lauren", "Dominator", "Kraagesh", "Loque", "Othello", "Gorge", "Cathode", "Tamika", "Visse", "Raykor", "Cryss"],
};

// count names of the theme, or of all of them mixed, in random order and
// none of them taken
export function pickNames(count, theme, taken) {
  const names = (theme ? NAMES[theme] : Object.values(NAMES).flat()).filter((name) => name !== taken);
  for (let i = names.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [names[i], names[j]] = [names[j], names[i]];
  }
  return names.slice(0, count);
}
