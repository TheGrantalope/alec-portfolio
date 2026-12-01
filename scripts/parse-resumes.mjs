import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const ASSETS_DIR = 'assets';

async function findNewestPdf(prefix) {
  const files = await fs.readdir(ASSETS_DIR);
  const matches = files.filter(f =>
    f.toLowerCase().startsWith(prefix.toLowerCase()) &&
    f.toLowerCase().endsWith('.pdf')
  );

  if (matches.length === 0) {
    throw new Error(`No PDF found in ${ASSETS_DIR}/ starting with "${prefix}"`);
  }

  const withTimes = await Promise.all(matches.map(async (file) => {
    const relPath = `${ASSETS_DIR}/${file}`;
    let timestamp = 0;

    try {
      const out = execFileSync('git', ['log', '-1', '--format=%ct', '--', relPath], { encoding: 'utf8' }).trim();
      if (out) timestamp = Number(out);
    } catch {
      // Fallback to filesystem mtime below
    }

    if (!timestamp) {
      const stat = await fs.stat(relPath);
      timestamp = Math.floor(stat.mtimeMs / 1000);
    }

    return { relPath, timestamp };
  }));

  withTimes.sort((a, b) => b.timestamp - a.timestamp);
  return withTimes[0].relPath;
}

const newestAd = await findNewestPdf('Seever_AD');
const newestGeneral = await findNewestPdf('Seever_General');

console.log(`Newest AD PDF:      ${newestAd}`);
console.log(`Newest General PDF: ${newestGeneral}`);

const htmlFiles = (await fs.readdir('.')).filter(f => f.endsWith('.html'));
let updatedCount = 0;

for (const file of htmlFiles) {
  const original = await fs.readFile(file, 'utf8');
  const updated = original
    .replace(/assets\/Seever_AD[^"']*\.pdf/gi, newestAd)
    .replace(/assets\/Seever_General[^"']*\.pdf/gi, newestGeneral);

  if (updated !== original) {
    await fs.writeFile(file, updated, 'utf8');
    console.log(`Updated links in ${file}`);
    updatedCount++;
  }
}

if (updatedCount === 0) {
  console.log('All HTML files already point to the newest PDFs.');
}