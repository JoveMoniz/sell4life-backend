// ======================================================
// SERIAL READER — reads a serial number / IMEI off a photo of a label, box
// or "About" screen, using Claude vision. Only a suggestion: the person
// always sees the number and confirms or corrects it before it's saved.
// Returns null when nothing usable came back (no key, refusal, unreadable
// photo, API error), so callers fall back to typing it in.
// ======================================================
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { getClient } from './aiCategoryMatch.js';

const ReadSchema = z.object({
  // The single most likely device serial number (or IMEI if that's all
  // there is), exactly as printed; empty string if none is readable.
  serial: z.string(),
  // Every other serial/IMEI-like code visible, exactly as printed.
  otherCodes: z.array(z.string()),
  readable: z.boolean(),
});

const SYSTEM_PROMPT = `You read device identifiers from photos for a second-hand electronics marketplace.
The photo shows a product label, box sticker, or a device's settings/"About" screen.
Return the device's serial number exactly as printed (keep letters, digits and dashes; no spaces, no labels like "S/N:").
If there's no serial number but there is an IMEI, return the IMEI as the serial.
Put any other serial/IMEI/model-number-like codes in otherCodes.
If nothing is legible, return an empty serial and readable=false. Never guess characters you can't see.`;

// Keep only characters a real serial/IMEI uses.
export function cleanSerial(s) {
  return String(s || '').trim().toUpperCase().replace(/^(S\/?N|SERIAL( NO\.?| NUMBER)?|IMEI\s*\d?)\s*[:#]?\s*/i, '').replace(/[^A-Z0-9\-/.]/g, '').slice(0, 64);
}

// Same unit? Ignores case and separators ("ab-12/3" = "AB123").
export function serialsMatch(a, b) {
  const k = (s) => cleanSerial(s).replace(/[-/.]/g, '');
  const x = k(a), y = k(b);
  return !!x && x === y;
}

export async function readSerialFromImage(buffer, mediaType) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const response = await getClient().messages.parse({
      model: 'claude-opus-5-6',
      max_tokens: 2000,
      output_config: { effort: 'low', format: zodOutputFormat(ReadSchema) },
      system: SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: buffer.toString('base64') } },
          { type: 'text', text: 'Read the serial number in this photo.' },
        ],
      }],
    });
    if (response.stop_reason !== 'end_turn' || !response.parsed_output) return null;
    const out = response.parsed_output;
    const serial = cleanSerial(out.serial);
    const others = [...new Set((out.otherCodes || []).map(cleanSerial).filter((c) => c.length >= 4 && c !== serial))].slice(0, 5);
    if (!serial && !others.length) return null;
    return { serial, others };
  } catch (err) {
    console.error('Serial read error:', err.message);
    return null;
  }
}
