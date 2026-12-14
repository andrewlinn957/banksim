import { randomInt } from 'node:crypto';

const adjectives = [
  'Amber', 'Azure', 'Bright', 'Brisk', 'Calm', 'Clever', 'Clear', 'Coastal',
  'Copper', 'Cosmic', 'Crimson', 'Dapper', 'Dawnlit', 'Dewy', 'Dusty', 'Earnest',
  'Emerald', 'Even', 'Fair', 'Fleet', 'Floral', 'Fresh', 'Frosty', 'Gentle',
  'Golden', 'Grand', 'Green', 'Hazy', 'Indigo', 'Ivory', 'Jade', 'Jolly',
  'Kind', 'Lively', 'Lucid', 'Lunar', 'Mellow', 'Merry', 'Misty', 'Modest',
  'Nimble', 'Noble', 'Northern', 'Opal', 'Patient', 'Peach', 'Plain', 'Plucky',
  'Quiet', 'Rapid', 'Ready', 'Rosy', 'Royal', 'Silver', 'Sleek', 'Solar',
  'Spry', 'Steady', 'Sturdy', 'Sunny', 'Swift', 'Teal', 'Violet', 'Witty',
] as const;
const nouns = [
  'Acorn', 'Alder', 'Alpaca', 'Aspen', 'Badger', 'Bay', 'Bee', 'Birch',
  'Bison', 'Brook', 'Cedar', 'Chough', 'Clover', 'Cormorant', 'Crane', 'Curlew',
  'Dipper', 'Dove', 'Elm', 'Falcon', 'Fern', 'Finch', 'Fox', 'Gannet',
  'Grove', 'Gull', 'Hare', 'Hazel', 'Heron', 'Hill', 'Ibis', 'Jay',
  'Kite', 'Lark', 'Linden', 'Lynx', 'Maple', 'Marten', 'Meadow', 'Oak',
  'Orchid', 'Otter', 'Owl', 'Pine', 'Pipit', 'Plum', 'Puffin', 'Reed',
  'Robin', 'Rowan', 'Seal', 'Siskin', 'Sparrow', 'Spruce', 'Starling', 'Swan',
  'Teal', 'Tern', 'Thistle', 'Thrush', 'Vale', 'Willow', 'Wren', 'Yew',
] as const;
export function allocateLeaderboardAlias(isTaken: (normalised: string) => boolean, pick = randomInt): string {
  for (let attempt=0; attempt<48; attempt++) {
    const first = pick(adjectives.length);
    const offset = pick(adjectives.length - 1);
    const name = [adjectives[first], adjectives[offset >= first ? offset + 1 : offset], nouns[pick(nouns.length)]].join(' ');
    if (!isTaken(name.toLowerCase())) return name;
  }
  throw new Error('No unused alias found');
}
