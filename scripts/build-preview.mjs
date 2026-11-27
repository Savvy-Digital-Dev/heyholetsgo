import { cp, mkdir, readdir, readFile, appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const output = resolve('dist');
const configFile = resolve('assets/js/config/env.js');
const isPreview = process.env.VERCEL_ENV === 'preview';
const keys = ['HOHO_PREVIEW_SUPABASE_URL', 'HOHO_PREVIEW_SUPABASE_PUBLISHABLE_KEY', 'HOHO_PREVIEW_VIDEO_URL'];
const values = keys.map(key => process.env[key]?.trim());
let config;

if (isPreview && values.some(Boolean)) {
  if (!values.every(Boolean)) throw new Error('Set all three HOHO_PREVIEW_* variables for Video Instructions.');
  const [supabaseUrl, publicKey, videoUrl] = values;
  const origin = value => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value.replace(/\/$/, '')) {
      throw new Error('Preview service URLs must be HTTPS origins.');
    }
    return url.origin;
  };
  let legacyRole;
  if (!publicKey.startsWith('sb_publishable_')) {
    try { legacyRole = JSON.parse(Buffer.from(publicKey.split('.')[1], 'base64url')).role; }
    catch { /* An invalid key is rejected below. */ }
  }
  if (!/^sb_publishable_[\w-]+$/.test(publicKey) && legacyRole !== 'anon') {
    throw new Error('Only a public Supabase key belongs in the HoHo frontend.');
  }
  const checkedSupabase = origin(supabaseUrl);
  const existingConfig = await readFile(configFile, 'utf8');
  if (existingConfig.includes(checkedSupabase)) throw new Error('Preview requires a separate Supabase project.');
  config = { SUPABASE_URL: checkedSupabase, SUPABASE_PUBLISHABLE_KEY: publicKey,
    VIDEO_INSTRUCTIONS_URL: origin(videoUrl) };
}

await mkdir(output, { recursive: true });
await cp('assets', resolve(output, 'assets'), { recursive: true });
const publicFiles = (await readdir('.')).filter(name => name === 'index.html' || /\.png$/i.test(name));
await Promise.all(publicFiles.map(file => cp(file, resolve(output, file))));
if (config) {
  await appendFile(resolve(output, 'assets/js/config/env.js'),
    '\nObject.assign(window.HOHO_ENV, ' + JSON.stringify(config) + ');\n');
}
