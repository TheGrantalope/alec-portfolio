import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = 'gemini-3.8-flash';
const ASSETS_DIR = 'assets';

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
      timestamp = Number(out) || 0;
    } catch {
      const stat = await fs.stat(relPath);
      timestamp = Math.floor(stat.mtimeMs / 1000);
    }

    return { relPath, timestamp };
  }));

  withTimes.sort((a, b) => b.timestamp - a.timestamp);
  return withTimes[0].relPath;
}

async function parsePdf(prefix, outputPath, schema, prompt) {
  const pdfPath = await findNewestPdf(prefix);
  console.log(`Using newest ${prefix} PDF: ${pdfPath}`);

  let output = { pdfPath, fallbackToPdf: true };

  if (API_KEY) {
    try {
      const pdfBuffer = await fs.readFile(pdfPath);
      const base64Pdf = pdfBuffer.toString('base64');

      let res;
      for (let attempt = 1; attempt <= 3; attempt++) {
        res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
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
            })
          }
        );

        if (res.status !== 503 && res.status !== 429) break;
        if (attempt < 3) {
          console.log(`API busy (${res.status}), retrying in ${attempt * 5}s...`);
          await new Promise(r => setTimeout(r, attempt * 5000));
        }
      }

      if (!res.ok) {
        throw new Error(`Gemini API error (${res.status}): ${await res.text()}`);
      }

      const data = await res.json();
      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) throw new Error(`Empty response for ${pdfPath}`);

      const parsed = JSON.parse(rawText);
      const isEmpty = (parsed.sections && parsed.sections.length === 0) ||
                      (parsed.experienceSections && parsed.experienceSections.length === 0);
      if (isEmpty) throw new Error(`Parsed JSON for ${pdfPath} appears empty.`);

      output = { pdfPath, fallbackToPdf: false, ...parsed };
      console.log(`Successfully parsed ${pdfPath} with Gemini.`);
    } catch (err) {
      console.warn(`Gemini failed for ${pdfPath}, falling back to PDF.js:`, err.message);
    }
  } else {
    console.warn(`No GEMINI_API_KEY found; using PDF.js fallback for ${pdfPath}.`);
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