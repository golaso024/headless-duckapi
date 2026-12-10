import { db } from 'sdk';
import { eq } from 'sdk/db';
import { config } from '../schema.js';
import { getMemory } from '../lib/memory.js';
export default async function () {
  const mem = await getMemory(1606408807);
  const fr = await db.select().from(config).where(eq(config.key, 'files:1606408807')).get();
  const f = fr ? JSON.parse(fr.value) : {};
  return { memoryLen: mem.length, memoryHead: mem.slice(0, 120), files: Object.keys(f).map(k => k + '(' + f[k].content.length + ')') };
}
