// Henter nye aktiviteter fra Strava til treningsdagboka (Stefans profil).
// Kjøres av GitHub sammen med varslene (se varsler.yml), omtrent hvert 10. minutt.
// Lagrer også en kortvarig lesenøkkel (gyldig i ca. 6 timer) i innstillinger/stravatoken,
// slik at knappen «Hent fra Strava nå» i appen kan hente direkte.
// Første gang: kjør «Koble til Strava» (strava-kobling.yml) med koden fra Strava.
//
// VIKTIG: Repoet er offentlig, og loggen kan leses av alle.
// Skriptet skriver derfor aldri navn, tider, puls eller andre data om turene i loggen.
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const HVEM = 'stefan';
const DAGER_BAKOVER = 10;
const MIN_PAUSE_MIN = 5;

const ID = (process.env.STRAVA_CLIENT_ID || '').trim();
const SECRET = (process.env.STRAVA_CLIENT_SECRET || '').trim();
const KODE = (process.env.STRAVA_KODE || '').trim();

if (!ID || !SECRET) {
  console.log('Strava er ikke satt opp (mangler STRAVA_CLIENT_ID eller STRAVA_CLIENT_SECRET). Hopper over.');
  process.exit(0);
}
let sa;
try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || ''); } catch { sa = null; }
if (!sa || !sa.project_id) {
  console.log('Fant ikke Firebase-nøkkelen. Hopper over.');
  process.exit(0);
}
initializeApp({ credential: cert(sa) });
const db = getFirestore();
const hemmelig = db.doc('hemmelig/strava');
const status = db.doc('innstillinger/strava');

async function token(body) {
  const r = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: ID, client_secret: SECRET, ...body }),
  });
  if (!r.ok) throw new Error('token-' + r.status);
  return r.json();
}
async function api(path, access) {
  const r = await fetch('https://www.strava.com/api/v3' + path, { headers: { Authorization: 'Bearer ' + access } });
  if (!r.ok) throw new Error('api-' + r.status);
  return r.json();
}

async function koble() {
  // Koden fra adresselinja kan limes inn med eller uten resten av adressen.
  const m = KODE.match(/code=([^&\s]+)/);
  const code = m ? m[1] : KODE;
  const t = await token({ code, grant_type: 'authorization_code' });
  if (!t.refresh_token) throw new Error('ingen-token');
  await hemmelig.set({ refresh: t.refresh_token, access: t.access_token, exp: t.expires_at, scope: String(t.scope || ''), sist: 0 });
  await status.set({ koblet: true, koblet_tid: new Date().toISOString() }, { merge: true });
  console.log('Strava er koblet til. Nye turer hentes automatisk fra nå av.');
}

async function hent() {
  const snap = await hemmelig.get();
  const s = snap.exists ? snap.data() : null;
  if (!s || !s.refresh) { console.log('Strava er ikke koblet til ennå. Kjør «Koble til Strava» først.'); return; }
  const manuell = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  if (!manuell && s.sist && Date.now() - s.sist < MIN_PAUSE_MIN * 60e3) return;

  let { access, exp, refresh } = s;
  if (!access || !exp || exp * 1000 < Date.now() + 5 * 60e3) {
    const t = await token({ grant_type: 'refresh_token', refresh_token: refresh });
    access = t.access_token; exp = t.expires_at; refresh = t.refresh_token || refresh;
  }
  await hemmelig.set({ access, exp, refresh, sist: Date.now() }, { merge: true });
  await db.doc('innstillinger/stravatoken').set({ access, exp, who: HVEM });

  const after = Math.floor((Date.now() - DAGER_BAKOVER * 864e5) / 1000);
  const list = [];
  for (let page = 1; page <= 4; page++) {
    const a = await api(`/athlete/activities?after=${after}&per_page=50&page=${page}`, access);
    list.push(...a);
    if (a.length < 50) break;
  }
  let nye = 0;
  for (const a of list) {
    const ref = db.doc('strava/' + a.id);
    if ((await ref.get()).exists) continue;
    let rpe = null;
    try { const d = await api('/activities/' + a.id, access); if (d.perceived_exertion) rpe = Math.round(d.perceived_exertion); } catch { /* ikke viktig */ }
    const start = String(a.start_date_local || '');
    await ref.set({
      who: HVEM,
      stravaId: String(a.id),
      navn: String(a.name || '').slice(0, 120),
      sport: a.sport_type || a.type || '',
      dato: start.slice(0, 10),
      start: start.slice(11, 16),
      sek: a.moving_time || 0,
      totalsek: a.elapsed_time || 0,
      km: Math.round((a.distance || 0) / 10) / 100,
      puls: a.average_heartrate ? Math.round(a.average_heartrate) : null,
      makspuls: a.max_heartrate ? Math.round(a.max_heartrate) : null,
      hm: a.total_elevation_gain ? Math.round(a.total_elevation_gain) : null,
      rpe,
      status: 'ny',
      hentet: new Date().toISOString(),
    });
    nye++;
  }
  await status.set({ koblet: true, sist: new Date().toISOString() }, { merge: true });
  console.log(`Strava: ${nye} ${nye === 1 ? 'ny aktivitet' : 'nye aktiviteter'}.`);
}

try {
  if (KODE) await koble(); else await hent();
} catch (e) {
  const m = String(e && e.message || e);
  if (m.startsWith('token-4')) {
    console.log('Strava avviste koden eller tilgangen (' + m + '). Kjør «Koble til Strava» på nytt med en ny kode.');
    await status.set({ koblet: false, feil: 'tilgang', tid: new Date().toISOString() }, { merge: true }).catch(() => {});
  } else {
    console.log('Strava: henting feilet (' + m + '). Prøver igjen senere.');
  }
  if (KODE) process.exit(1);
}
process.exit(0);
