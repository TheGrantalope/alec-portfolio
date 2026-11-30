import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const ASSETS_DIR = 'assets';
const FORCE_REPARSE = process.argv.includes('--force');

const AD_SCHEMA = {
  type: 'OBJECT',
  properties: {
    sections: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          heading: { type: 'STRING' },
          credits: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                role: { type: 'STRING' },
                title: { type: 'STRING' },
                meta: { type: 'STRING', description: 'Format and year, e.g. Feature Film (2026)' },
                crew: { type: 'STRING', description: 'Crew line, e.g. 1st AD: Name. Director: Name.' },
                location: { type: 'STRING' }
              },
              required: ['role', 'title', 'meta', 'crew', 'location']
            }
          }
        },
        required: ['heading', 'credits']
      }
    },
    misc: { type: 'ARRAY', items: { type: 'STRING' } },
    footnote: { type: 'STRING', nullable: true }
  },
  required: ['sections', 'misc']
};

const GENERAL_SCHEMA = {
  type: 'OBJECT',
  properties: {
    experienceSections: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          heading: { type: 'STRING' },
          items: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                title: { type: 'STRING' },
                org: { type: 'STRING' },
                location: { type: 'STRING', nullable: true },
                dates: { type: 'STRING' },
                bullets: { type: 'ARRAY', items: { type: 'STRING' } }
              },
              required: ['title', 'org', 'dates', 'bullets']
            }
          }
        },
        required: ['heading', 'items']
      }
    },
    skills: { type: 'ARRAY', items: { type: 'STRING' } },
    education: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          school: { type: 'STRING' },
          degree: { type: 'STRING' },
          honors: { type: 'STRING', nullable: true },
          location: { type: 'STRING', nullable: true },
          dates: { type: 'STRING' }
        },
        required: ['school', 'degree', 'dates']
      }
    }
  },
  required: ['experienceSections', 'skills', 'education']
};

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

async function readExistingJson(outputPath) {
  try {
    return JSON.parse(await fs.readFile(outputPath, 'utf8'));
  } catch {
    return null;
  }
}

async function callGemini(base64Pdf, schema, prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`;
  const body = JSON.stringify({
    contents: [{
      parts: [
        { inline_data: { mime_type: 'application/pdf', data: base64Pdf } },
        { text: prompt }
      ]
    }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: schema,
      temperature: 0.1
    }
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });

      if (res.ok) return await res.json();

      const errText = await res.text();
      const isDailyQuota = res.status === 429 && /PerDay|FreeTier/i.test(errText);
      const isRetryable = (res.status === 503 || res.status === 429) && !isDailyQuota;

      if (!isRetryable || attempt === 3) {
        throw new Error(`Gemini API error (${res.status}): ${errText}`);
      }

      console.log(`API busy (${res.status}), retrying in ${attempt * 5}s...`);
      await new Promise(r => setTimeout(r, attempt * 5000));
    } catch (err) {
      if (attempt === 3 || err.message.startsWith('Gemini API error')) throw err;
      console.log(`Network error (${err.message}), retrying in ${attempt * 5}s...`);
      await new Promise(r => setTimeout(r, attempt * 5000));
    }
  }
}

async function parsePdf(prefix, outputPath, schema, prompt) {
  const pdfPath = await findNewestPdf(prefix);
  const pdfBuffer = await fs.readFile(pdfPath);
  const sourceHash = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
  const existing = await readExistingJson(outputPath);

  console.log(`Using newest ${prefix} PDF: ${pdfPath}`);

  // Skip API call if we already have valid parsed HTML data for this exact PDF
  if (
    !FORCE_REPARSE &&
    existing &&
    existing.fallbackToPdf === false &&
    existing.sourceHash === sourceHash &&
    existing.pdfPath === pdfPath
  ) {
    console.log(`Unchanged (${sourceHash.slice(0, 8)}); keeping existing ${outputPath}.`);
    return;
  }

  let output = null;

  if (API_KEY) {
    try {
      const data = await callGemini(pdfBuffer.toString('base64'), schema, prompt);
      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) throw new Error(`Empty response for ${pdfPath}`);

      const parsed = JSON.parse(rawText);
      const isEmpty =
        (parsed.sections && parsed.sections.length === 0) ||
        (parsed.experienceSections && parsed.experienceSections.length === 0);
      if (isEmpty) throw new Error(`Parsed JSON for ${pdfPath} appears empty.`);

      output = { pdfPath, sourceHash, fallbackToPdf: false, ...parsed };
      console.log(`Successfully parsed ${pdfPath} with Gemini.`);
    } catch (err) {
      console.warn(`Gemini failed for ${pdfPath}:`, err.message);
    }
  } else {
    console.warn(`No GEMINI_API_KEY found for ${pdfPath}.`);
  }

  if (!output) {
    // Keep existing valid parsed JSON if it's for the same file instead of downgrading to PDF.js
    if (existing && existing.fallbackToPdf === false && existing.sourceHash === sourceHash) {
      console.log(`Preserving existing parsed ${outputPath}.`);
      return;
    }
    output = { pdfPath, sourceHash, fallbackToPdf: true };
    console.warn(`Writing PDF.js fallback for ${pdfPath}.`);
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(`Updated ${outputPath}`);
}

await parsePdf(
  'Seever_AD',
  'data/resume-ad.json',
  AD_SCHEMA,
  'Extract this Assistant Director / PA credit sheet into the JSON schema. Preserve asterisks (*) on roles, keep section headings in order, and fix any minor OCR spacing issues without altering names or project titles.'
);

await parsePdf(
  'Seever_General',
  'data/resume-general.json',
  GENERAL_SCHEMA,
  'Extract this General Production resume into the JSON schema. Keep sections, dates, and bullet points accurate, and preserve exact capitalization for proper nouns and software names.'
);