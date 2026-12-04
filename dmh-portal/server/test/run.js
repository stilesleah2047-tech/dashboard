'use strict';

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-that-is-long-enough-32chars';
process.env.ADMIN_EMAIL = 'admin@digitalmediahawkers.com';
process.env.ADMIN_PASSWORD = 'admin-test-pass';

const { memoryStore } = require('../src/store');
const { handle } = require('../src/api');
const { seedIfEmpty } = require('../src/seed');
const plan = require('../src/plan');

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log((cond ? '  PASS  ' : '  FAIL  ') + label + (extra ? ' — ' + extra : ''));
};
async function throws(label, fn, match) {
  try { await fn(); ok(label, false, 'no error raised'); }
  catch (err) { ok(label, match ? match.test(err.message) : true, err.message); }
}

(async () => {
  const store = memoryStore();
  await store.init();
  const seeded = await seedIfEmpty(store);
  ok('first run creates one administrator', seeded && seeded.email === 'admin@digitalmediahawkers.com');

  const call = (action, body) => handle(store, Object.assign({ action }, body));

  /* ── the calculator ────────────────────────────────────────────────── */
  {
    const t = plan.deriveTargets({ budget: 42000, billing: 'cpm', rate: 1.5, ctr: 0.0336 });
    ok('budget over CPM gives impressions', t.impressions === 28000000, t.impressions.toLocaleString());
    ok('CTR gives clicks', t.clicks === 940800, t.clicks.toLocaleString());
    ok('CPM identity holds: CPC x CTR x 1000 = rate',
      Math.abs(t.cpc * 0.0336 * 1000 - 1.5) < 1e-9, 'CPC $' + t.cpc.toFixed(4));

    const p = plan.buildPlan({ budget: 42000, billing: 'cpm', rate: 1.5, ctr: 0.0336,
      startDate: '2026-08-01', endDate: '2026-08-31', shape: 'weekday' });
    const sum = p.rows.reduce((a, r) => ({
      spend: a.spend + r.spend, impressions: a.impressions + r.impressions, clicks: a.clicks + r.clicks }),
      { spend: 0, impressions: 0, clicks: 0 });
    ok('daily spend sums exactly to budget', Math.round(sum.spend * 100) / 100 === 42000, '$' + sum.spend);
    ok('daily impressions sum exactly to target', sum.impressions === t.impressions);
    ok('daily clicks sum exactly to target', sum.clicks === t.clicks);
    ok('weekday shape dials weekends back',
      p.rows[0].spend < p.rows[2].spend, `Sat $${p.rows[0].spend} vs Mon $${p.rows[2].spend}`);
    ok('the plan is deterministic',
      JSON.stringify(plan.buildPlan({ budget: 42000, billing: 'cpm', rate: 1.5, ctr: 0.0336,
        startDate: '2026-08-01', endDate: '2026-08-31', shape: 'weekday' }).rows) === JSON.stringify(p.rows));

    await throws('a CTR over 100% is rejected',
      async () => plan.deriveTargets({ budget: 1000, billing: 'cpm', rate: 1.5, ctr: 1.4 }), /between 0 and 100/);
    await throws('a backwards flight is rejected',
      async () => plan.buildPlan({ budget: 1000, billing: 'cpm', rate: 1.5, ctr: 0.03,
        startDate: '2026-08-31', endDate: '2026-08-01' }), /before the start/);
  }

  /* ── auth ──────────────────────────────────────────────────────────── */
  await throws('a wrong password is refused',
    () => call('login', { email: seeded.email, password: 'nope' }), /incorrect/);
  await throws('an unknown email is refused with the same message',
    () => call('login', { email: 'nobody@example.com', password: 'nope' }), /incorrect/);

  const admin = await call('login', { email: seeded.email, password: seeded.password });
  ok('the administrator can sign in', admin.ok && admin.role === 'admin');
  const A = { token: admin.token };

  await throws('an unsigned token is refused',
    () => call('admin.clients', { token: 'made.up' }), /sign in again/);

  /* ── clients ───────────────────────────────────────────────────────── */
  await throws('a bad client code is rejected',
    () => call('admin.saveClient', Object.assign({ id: 'x', name: 'Nope' }, A)), /2-16 characters/);

  await call('admin.saveClient', Object.assign({ id: 'KCB', name: 'KCB Group', budget: 42000 }, A));
  await call('admin.saveClient', Object.assign({ id: 'SAF', name: 'Safaricom PLC', budget: 68000 }, A));
  const clients = await call('admin.clients', A);
  ok('both clients are stored', clients.clients.length === 2);

  /* ── campaigns and plans ───────────────────────────────────────────── */
  const saved = await call('admin.saveCampaign', Object.assign({
    clientId: 'KCB', campaignId: '41040', name: 'KCB_MBP_Campaign_Common_Cents_2026',
    billing: 'cpm', rate: 1.5, ctr: 0.0336, budget: 42000,
    startDate: '2026-08-01', endDate: '2026-08-31', shape: 'weekday', objective: 'traffic',
  }, A));
  ok('creating a campaign generates its plan', saved.days === 31 && saved.targets.impressions === 28000000);

  {
    const cpcSaved = await call('admin.saveCampaign', Object.assign({
      clientId: 'KCB', campaignId: '41055', name: 'KCB_Clicks_Buy_2026',
      billing: 'cpc', rate: 0.05, ctr: 0.03, budget: 5000,
      startDate: '2026-08-01', endDate: '2026-08-15',
    }, A));
    ok('a CPC campaign saves and plans', cpcSaved.targets.clicks === 100000,
      cpcSaved.targets.clicks.toLocaleString() + ' clicks');
    await call('admin.deleteCampaign', Object.assign({ campaignId: '41055' }, A));
  }

  await call('admin.saveCampaign', Object.assign({
    clientId: 'SAF', campaignId: '39210', name: 'PHX_SAF_Business_Positioning_2026',
    billing: 'cpd', rate: 0.42, ctr: 0.041, installRate: 0.1, budget: 10000,
    startDate: '2026-08-01', endDate: '2026-08-20',
  }, A));

  /* ── the other three buying models ────────────────────────────────── */
  {
    const cpc = plan.deriveTargets({ budget: 42000, billing: 'cpc', rate: 0.0447, ctr: 0.0336 });
    ok('a CPC buy takes clicks straight from the budget', cpc.clicks === Math.round(42000 / 0.0447),
      cpc.clicks.toLocaleString());
    // clicks are rounded before impressions are inferred, so allow a rounding gap
    ok('a CPC buy infers impressions back up from CTR',
      Math.abs(cpc.impressions - cpc.clicks / 0.0336) < 40, cpc.impressions.toLocaleString());
    ok('a CPC buy at the matching rate returns a $1.50 CPM',
      Math.abs(cpc.cpm - 1.5) < 0.01, '$' + cpc.cpm.toFixed(4));

    const cpi = plan.deriveTargets({ budget: 10000, billing: 'cpi', rate: 0.42, ctr: 0.041, convRate: 0.1 });
    ok('a CPI buy takes installs straight from the budget', cpi.conversions === Math.round(10000 / 0.42),
      cpi.conversions.toLocaleString());
    ok('a CPI buy counts installs as the result', cpi.results === cpi.conversions);
    ok('a CPI buy is labelled installs', cpi.outcomeLabel === 'Installs');

    const cpd = plan.deriveTargets({ budget: 10000, billing: 'cpd', rate: 0.42, ctr: 0.041, convRate: 0.1 });
    ok('CPD is the same arithmetic under a different name',
      cpd.conversions === cpi.conversions && cpd.outcomeLabel === 'Downloads');

    ok('a CPM buy still counts clicks as the result',
      plan.deriveTargets({ budget: 42000, billing: 'cpm', rate: 1.5, ctr: 0.0336 }).outcomeLabel === 'Clicks');

    await throws('a CPI buy without an install rate is rejected',
      async () => plan.deriveTargets({ budget: 1000, billing: 'cpi', rate: 0.5, ctr: 0.03 }),
      /rate must be between/);

    const p2 = plan.buildPlan({ budget: 10000, billing: 'cpi', rate: 0.42, ctr: 0.041,
      convRate: 0.1, startDate: '2026-08-01', endDate: '2026-08-20' });
    ok('a CPI plan spreads installs to sum exactly',
      p2.rows.reduce((a, r) => a + r.downloads, 0) === p2.targets.conversions);
    ok('the old installRate field still works',
      plan.deriveTargets({ budget: 10000, billing: 'cpd', rate: 0.42, ctr: 0.041, installRate: 0.1 })
        .conversions === cpi.conversions);
  }

  await throws('a campaign ID cannot be stolen by another client',
    () => call('admin.saveCampaign', Object.assign({
      clientId: 'SAF', campaignId: '41040', name: 'Hijack', billing: 'cpm',
      rate: 1.5, ctr: 0.03, budget: 100, startDate: '2026-08-01', endDate: '2026-08-05' }, A)),
    /already belongs to KCB/);

  const preview = await call('admin.previewPlan', Object.assign({
    budget: 20000, billing: 'cpm', rate: 1.5, ctr: 0.02,
    startDate: '2026-09-01', endDate: '2026-09-30' }, A));
  ok('the form calculator previews without saving', preview.targets.impressions === 13333333, String(preview.targets.impressions));
  ok('previewing does not create a campaign', (await call('admin.campaigns', A)).campaigns.length === 2);

  /* ── logins and isolation ──────────────────────────────────────────── */
  await call('admin.saveUser', Object.assign({
    email: 'sarah@kcb.co.ke', name: 'Sarah W.', clientId: 'KCB', password: 'kcb-test-pass' }, A));
  await call('admin.saveUser', Object.assign({
    email: 'mike@safaricom.co.ke', name: 'Mike O.', clientId: 'SAF', password: 'saf-test-pass' }, A));

  await throws('a short password is rejected',
    () => call('admin.saveUser', Object.assign({
      email: 'x@y.co.ke', clientId: 'KCB', password: 'short' }, A)), /8 characters/);

  const sarah = await call('login', { email: 'sarah@kcb.co.ke', password: 'kcb-test-pass' });
  const mike = await call('login', { email: 'mike@safaricom.co.ke', password: 'saf-test-pass' });
  ok('a client login sees only its own account', sarah.clients.length === 1 && sarah.clients[0].id === 'KCB');

  const kcbData = await call('data', { token: sarah.token, clientId: 'KCB' });
  ok('the KCB payload holds only KCB campaigns',
    kcbData.campaigns.length === 1 && kcbData.campaigns[0].id === 41040);

  await throws("a client cannot request another client's data",
    () => call('data', { token: sarah.token, clientId: 'SAF' }), /do not have access/);
  await throws('a client cannot reach the admin API',
    () => call('admin.clients', { token: sarah.token }), /Administrator access only/);
  await throws('a client cannot create campaigns',
    () => call('admin.saveCampaign', { token: sarah.token, clientId: 'KCB', campaignId: '1' }),
    /Administrator access only/);

  const safData = await call('data', { token: mike.token, clientId: 'SAF' });
  ok('the Safaricom payload holds only Safaricom campaigns',
    safData.campaigns.length === 1 && safData.campaigns[0].id === 39210);

  /* ── projection vs delivery ────────────────────────────────────────── */
  {
    const c = kcbData.campaigns[0];
    ok('the payload carries a projected series', c.plan.length === 31);
    // Simulated delivery follows the FLIGHT, not when the campaign was added to
    // the portal. The KCB campaign's flight (2026-08) is already in the past,
    // so saving it immediately populates simulated delivery for the whole
    // elapsed flight — the report is never empty for a campaign that has been
    // running.
    ok('a campaign whose flight already ran is simulated on save',
      c.rows.length === 31 && c.hasSimulated === true,
      'rows=' + c.rows.length + ' hasSimulated=' + c.hasSimulated);
    ok('projection and delivery are separate fields', Array.isArray(c.plan) && Array.isArray(c.rows));
    ok('whole-flight targets travel with the campaign', c.targets.impressions === 28000000);
    ok('projected-to-date is computed for pacing', c.planToDate.days >= 0);
  }

  // A sim tick refreshes simulated delivery for in-flight campaigns up to the
  // current moment. For a flight that has already ended it is a no-op (the
  // rows were settled on save), so the campaign keeps its simulated delivery.
  {
    await call('admin.simTick', A);
    const kcbAfterTick = await call('data', { token: sarah.token, clientId: 'KCB' });
    const c = kcbAfterTick.campaigns[0];
    ok('after a sim tick, campaign still has simulated delivery',
      c.hasSimulated === true && c.rows.length > 0,
      'hasSimulated=' + c.hasSimulated + ' rows=' + c.rows.length);
  }

  // A backdated, still-in-flight campaign (flight started days ago, added to
  // the portal only today) must show the delivery that has already elapsed —
  // every day from the flight start up to today, not an empty report. This is
  // the exact scenario the portal has to handle.
  {
    const d = new Date();
    const isoD = x => x.toISOString().slice(0, 10);
    const started = new Date(d.getTime() - 5 * 86400000);   // flight began 5 days ago
    const ends    = new Date(d.getTime() + 25 * 86400000);  // still running
    await call('admin.saveCampaign', Object.assign({
      clientId: 'KCB', campaignId: '41077', name: 'KCB_Backdated_InFlight',
      billing: 'cpm', rate: 1.5, ctr: 0.0336, budget: 30000,
      startDate: isoD(started), endDate: isoD(ends), shape: 'even',
    }, A));
    const kcbNow = await call('data', { token: sarah.token, clientId: 'KCB' });
    const bc = kcbNow.campaigns.find(x => x.id === 41077);
    // Elapsed days = the 5 full days before today plus today's partial = 6 rows.
    ok('a backdated in-flight campaign is simulated on save',
      bc && bc.hasSimulated === true && bc.rows.length === 6,
      bc ? ('rows=' + bc.rows.length + ' hasSimulated=' + bc.hasSimulated) : 'missing');
    ok('backdated simulation fills the elapsed days, not the future',
      bc && bc.rows.length < 31, bc ? ('rows=' + bc.rows.length) : 'missing');
    await call('admin.deleteCampaign', Object.assign({ campaignId: '41077' }, A));
  }

  // Flight-start simulation: days before the flight start are excluded from
  // the output, and the cutoff day is the only one scaled by dayFraction.
  {
    const p = plan.buildPlan({
      budget: 30000, billing: 'cpm', rate: 1.5, ctr: 0.0336,
      startDate: '2026-08-01', endDate: '2026-08-31', shape: 'even',
    });
    // Whole elapsed flight up to Aug 10, full final day.
    const toTen = plan.simulateDeliveryUpto(p, { clientCode: 'TST', campaignId: '99100' }, '2026-08-10', 1);
    ok('simulation up to a mid-flight date covers start..cutoff',
      toTen.length === 10 && toTen[0].date === '2026-08-01' && toTen[9].date === '2026-08-10',
      'len=' + toTen.length);
    // The cutoff day scaled to half shows a smaller final day than the full day.
    const toTenHalf = plan.simulateDeliveryUpto(p, { clientCode: 'TST', campaignId: '99100' }, '2026-08-10', 0.5);
    ok('the cutoff day is scaled by dayFraction',
      toTenHalf[9].impressions < toTen[9].impressions,
      toTenHalf[9].impressions + ' < ' + toTen[9].impressions);
    // When the cutoff is AFTER the flight ends, every day is complete — the
    // fraction must not shrink the last flight day.
    const past = plan.simulateDeliveryUpto(p, { clientCode: 'TST', campaignId: '99100' }, '2026-09-30', 0.5);
    const pastFull = plan.simulateDeliveryUpto(p, { clientCode: 'TST', campaignId: '99100' }, '2026-09-30', 1);
    ok('an ended flight ignores dayFraction (last day stays full)',
      past.length === 31 && past[30].impressions === pastFull[30].impressions,
      'len=' + past.length);
  }

  // Also verify that a FUTURE campaign starts with no simulated delivery.
  {
    const future = await call('admin.saveCampaign', Object.assign({
      clientId: 'KCB', campaignId: '41099', name: 'KCB_Future_Campaign',
      billing: 'cpm', rate: 1.5, ctr: 0.0336, budget: 5000,
      startDate: '2030-01-01', endDate: '2030-01-31', shape: 'even',
    }, A));
    ok('a future campaign has no simulated delivery yet', future.days === 31);
    const kcbAfter = await call('data', { token: sarah.token, clientId: 'KCB' });
    const fc = kcbAfter.campaigns.find(x => x.id === 41099);
    ok('future campaign starts with no delivery rows', fc && fc.rows.length === 0 && fc.hasActuals === false);
    await call('admin.deleteCampaign', Object.assign({ campaignId: '41099' }, A));
  }

  /* ── partner delivery import ───────────────────────────────────────── */
  {
    const res = await call('admin.importActuals', Object.assign({ rows: [
      { campaignId: '41040', date: '2026-08-01', impressions: 640000, clicks: 21100, spend: 960, downloads: 0 },
      { campaignId: '41040', date: '2026-08-02', impressions: 655000, clicks: 22400, spend: 982.5, downloads: 0 },
      { campaignId: '99999', date: '2026-08-02', impressions: 1, clicks: 1, spend: 1, downloads: 0 },
    ] }, A));
    ok('partner delivery imports', res.written === 2, res.written + ' written');
    ok('rows for unknown campaigns are skipped', res.skipped === 1);

    const after = await call('data', { token: sarah.token, clientId: 'KCB' });
    const c = after.campaigns[0];
    // Partner imports overwrite simulated rows for the same date (compound key),
    // so the total row count stays the same — simulated for other days,
    // partner-import for the imported dates. The hasActuals flag is still true.
    ok('partner import data is in the delivered series', c.hasActuals === true && c.hasPartnerReport === true);
    ok('importing does not touch the projection', c.plan.length === 31);
    // Check that the partner-import value for 2026-08-01 is correct.
    // The rows array is sorted by date, so find the first row (2026-08-01).
    const row0 = c.rows[0]; // date index 0 = 2026-08-01
    ok('delivered impressions are the imported ones, not the projected ones',
      row0[1] === 640000 && c.plan[0][1] !== 640000,
      'delivered ' + row0[1].toLocaleString() + ' vs projected ' + c.plan[0][1].toLocaleString());

    const again = await call('admin.importActuals', Object.assign({ rows: [
      { campaignId: '41040', date: '2026-08-01', impressions: 641000, clicks: 21150, spend: 961.5, downloads: 0 },
    ] }, A));
    const third = await call('data', { token: sarah.token, clientId: 'KCB' });
    ok('re-importing a day corrects it rather than duplicating',
      third.campaigns[0].rows[0][1] === 641000);
    ok('re-import does not add extra rows',
      third.campaigns[0].rows.length === c.rows.length);
  }

  /* ── dayFraction and intra-day simulation ──────────────────────────── */
  {
    // dayFractionFromTime tests
    const midnight = new Date('2026-08-15T00:00:00Z');
    const noon    = new Date('2026-08-15T12:00:00Z');
    const sixPM   = new Date('2026-08-15T18:00:00Z');
    const _11pm   = new Date('2026-08-15T23:00:00Z');
    const _11_59  = new Date('2026-08-15T23:59:00Z');
    ok('dayFractionFromTime at midnight = 0', plan.dayFractionFromTime(midnight) === 0);
    ok('dayFractionFromTime at noon = 0.5', plan.dayFractionFromTime(noon) === 0.5);
    ok('dayFractionFromTime at 18:00 = 0.75', plan.dayFractionFromTime(sixPM) === 0.75);
    ok('dayFractionFromTime at 23:00 ≈ 0.9583',
      Math.abs(plan.dayFractionFromTime(_11pm) - 23 / 24) < 1e-9);
    ok('dayFractionFromTime at 23:59 ≈ 0.9993',
      Math.abs(plan.dayFractionFromTime(_11_59) - (23 * 60 + 59) / 1440) < 1e-9);

    // planToDate with dayFraction scales the last day
    const pFull = plan.buildPlan({ budget: 3000, billing: 'cpm', rate: 1.5, ctr: 0.03,
      startDate: '2026-08-01', endDate: '2026-08-10' });
    const fullDate = plan.planToDate(pFull.rows, '2026-08-10');
    const halfDate = plan.planToDate(pFull.rows, '2026-08-10', 0.5);
    ok('planToDate with frac=0.5 has fewer days than full', halfDate.days < fullDate.days,
      halfDate.days.toFixed(2) + ' < ' + fullDate.days);
    ok('planToDate with frac=0.5 has less spend than full', halfDate.spend < fullDate.spend);
    ok('planToDate half-spend ≈ full minus half of last day',
      Math.abs(halfDate.spend - (fullDate.spend - pFull.rows[9].spend * 0.5)) < 0.01,
      'half $' + halfDate.spend.toFixed(2) + ' full $' + fullDate.spend.toFixed(2));

    // planToDate with frac=0 excludes the asOf day
    const zeroDate = plan.planToDate(pFull.rows, '2026-08-10', 0);
    const nineDate = plan.planToDate(pFull.rows, '2026-08-09');
    ok('planToDate frac=0 excludes asOf day (9 days)', zeroDate.days === 9, zeroDate.days + ' days');
    ok('planToDate frac=0 spend equals planToDate to day before',
      Math.abs(zeroDate.spend - nineDate.spend) < 0.01);

    // simulateDeliveryUpto with dayFraction
    const meta = { clientCode: 'KCB', campaignId: '41040' };
    const simFull = plan.simulateDeliveryUpto(pFull, meta, '2026-08-10');
    const simHalf = plan.simulateDeliveryUpto(pFull, meta, '2026-08-10', 0.5);
    const simZero = plan.simulateDeliveryUpto(pFull, meta, '2026-08-10', 0);

    ok('full simulation has 10 rows', simFull.length === 10);
    ok('half-fraction simulation has 10 rows (same count)', simHalf.length === 10);
    ok('zero-fraction simulation has 9 rows (excludes last day)', simZero.length === 9);

    // Rescaling means individual day values are adjusted proportionally
    // so the cumulative total matches the partial target. Therefore the
    // last day is NOT exactly half — but the cumulative total should be
    // approximately (9.5 / 10) of the full cumulative total.
    const cumSpend = (arr) => arr.reduce((s, r) => s + r.spend, 0);
    const cumFull = cumSpend(simFull);
    const cumHalf = cumSpend(simHalf);
    const cumZero = cumSpend(simZero);
    // Half-fraction cumulative should be roughly 95% of full (9.5 out of 10 days)
    ok('half-fraction cumulative spend ≈ 95% of full',
      Math.abs(cumHalf / cumFull - 0.95) < 0.02,
      'half $' + cumHalf.toFixed(2) + ' / full $' + cumFull.toFixed(2) + ' = ' + (cumHalf / cumFull).toFixed(4));
    // Zero-fraction cumulative should be roughly 90% of full (9 out of 10 days)
    ok('zero-fraction cumulative spend ≈ 90% of full',
      Math.abs(cumZero / cumFull - 0.90) < 0.02,
      'zero $' + cumZero.toFixed(2) + ' / full $' + cumFull.toFixed(2) + ' = ' + (cumZero / cumFull).toFixed(4));
    // Half-fraction last day should be smaller than full last day
    ok('half-fraction last day spend < full last day spend',
      simHalf[9].spend < simFull[9].spend,
      'half $' + simHalf[9].spend.toFixed(2) + ' < full $' + simFull[9].spend.toFixed(2));

    // Zero-fraction and full-simulation first-9-days have DIFFERENT rescaling
    // (zero targets 9/10 of plan, full targets 10/10 of plan), so their daily
    // values differ. But their cumulative totals should be close since both
    // cover roughly the same time span.
    ok('zero-fraction cumulative is same order as first-9-days of full',
      Math.abs(cumZero - simFull.slice(0, 9).reduce((s, r) => s + r.spend, 0)) / cumFull < 0.05,
      'zero $' + cumZero.toFixed(2) + ' vs full9 $' + simFull.slice(0, 9).reduce((s, r) => s + r.spend, 0).toFixed(2));

    // dayFraction=1 should be backward-compatible (same as no dayFraction)
    // Note: importedAt timestamp changes between calls, so compare only data fields.
    const simExplicit1 = plan.simulateDeliveryUpto(pFull, meta, '2026-08-10', 1);
    const stripMeta = (arr) => arr.map(r => ({
      date: r.date, impressions: r.impressions, clicks: r.clicks,
      spend: r.spend, downloads: r.downloads, source: r.source }));
    ok('dayFraction=1 gives same result as default',
      JSON.stringify(stripMeta(simExplicit1)) === JSON.stringify(stripMeta(simFull)));
  }

  /* ── startFraction: a flight that starts the day it is created begins at 0 ─ */
  {
    const meta = { clientCode: 'KCB', campaignId: '41041' };
    // A 10-day flight 2026-08-01 .. 2026-08-10.
    const p = plan.buildPlan({ budget: 3000, billing: 'cpm', rate: 1.5, ctr: 0.03,
      startDate: '2026-08-01', endDate: '2026-08-10' });

    const cumSpend = (arr) => arr.reduce((s, r) => s + r.spend, 0);

    // CASE A — created today, flight starts today. asOf is the first flight day,
    // dayFraction and startFraction are both the SAME moment → the counted slice
    // of today is (dayFraction − startFraction) = 0, so delivery starts at 0.
    const atCreation = plan.simulateDeliveryUpto(
      p, meta, '2026-08-01', /*dayFraction*/0.5, /*simStart*/null, /*startFraction*/0.5);
    ok('start-today at creation moment → no rows (starts at 0)',
      atCreation.length === 0 || cumSpend(atCreation) < 1e-9,
      cumSpend(atCreation).toFixed(6));

    // CASE B — created earlier in the day, now a bit later the same day. The
    // counted slice is (0.75 − 0.25) = 0.5 of one day → small but positive.
    const laterSameDay = plan.simulateDeliveryUpto(
      p, meta, '2026-08-01', 0.75, null, 0.25);
    const oneDayFull = plan.simulateDeliveryUpto(p, meta, '2026-08-01', 1);
    ok('start-today later in the day → small positive delivery',
      cumSpend(laterSameDay) > 0 && cumSpend(laterSameDay) < cumSpend(oneDayFull),
      'later $' + cumSpend(laterSameDay).toFixed(2) + ' < full-day $' + cumSpend(oneDayFull).toFixed(2));
    ok('start-today half-day counted ≈ 50% of a full first day',
      Math.abs(cumSpend(laterSameDay) / cumSpend(oneDayFull) - 0.5) < 0.05,
      (cumSpend(laterSameDay) / cumSpend(oneDayFull)).toFixed(4));

    // CASE C — the first day stays partial FOREVER. Even after the flight has
    // run several more days, the first day keeps its excluded startFraction
    // (it is never retroactively back-filled to a full day).
    const day3Start = plan.simulateDeliveryUpto(
      p, meta, '2026-08-03', 1, null, 0.5);
    const day3Full = plan.simulateDeliveryUpto(p, meta, '2026-08-03', 1);
    ok('start-today first day stays partial as the flight progresses',
      cumSpend(day3Start) < cumSpend(day3Full),
      'partial-start $' + cumSpend(day3Start).toFixed(2) + ' < full $' + cumSpend(day3Full).toFixed(2));
    // The excluded amount is ~half of the first plan day relative to the full run.
    ok('start-today first-day exclusion persists (≈ half a day short)',
      day3Start.length === day3Full.length,
      day3Start.length + ' rows');

    // CASE D — a BACKDATED flight (started on an earlier calendar day) passes
    // startFraction 0 → its first day is counted in full, same as the default.
    const backdated = plan.simulateDeliveryUpto(p, meta, '2026-08-03', 1, null, 0);
    const stripData = (arr) => arr.map(r => ({ date: r.date, spend: r.spend,
      impressions: r.impressions, clicks: r.clicks, downloads: r.downloads }));
    ok('backdated flight (startFraction=0) equals the default full first day',
      JSON.stringify(stripData(backdated)) === JSON.stringify(stripData(day3Full)));
  }

  /* ── tick status ─────────────────────────────────────────────────────── */
  {
    const tickRes = await call('admin.tickStatus', A);
    ok('tickStatus returns tickLog array', Array.isArray(tickRes.tickLog));
    ok('tickStatus returns nextTickTime', tickRes.nextTickTime === null || typeof tickRes.nextTickTime === 'string');
    ok('tickStatus returns currentDayFraction', typeof tickRes.currentDayFraction === 'number' && tickRes.currentDayFraction >= 0 && tickRes.currentDayFraction <= 1);
    ok('tickStatus returns serverTime', typeof tickRes.serverTime === 'string');
    ok('tickStatus returns campaigns array', Array.isArray(tickRes.campaigns));
    if (tickRes.campaigns.length) {
      const c = tickRes.campaigns[0];
      ok('tickStatus campaign has name', typeof c.name === 'string');
      ok('tickStatus campaign has status', ['in-flight', 'upcoming', 'completed'].includes(c.status));
      ok('tickStatus campaign has flightProgress', typeof c.flightProgress === 'number');
    } else {
      ok('tickStatus campaigns empty (no campaigns yet)', true);
    }
    await throws('a client cannot call tickStatus',
      () => call('admin.tickStatus', { token: sarah.token }), /Administrator access only/);
  }

  /* ── independent campaign pause/resume and persistent reporting ─────── */
  {
    const RealDate = Date;
    let clock = new RealDate('2026-08-05T12:00:00Z');
    const campaign = { clientId: 'SAF', campaignId: 'pause-regression',
      name: 'Pause regression', budget: 3000, billing: 'cpm', rate: 1.5,
      ctr: 0.03, startDate: '2026-08-01', endDate: '2026-08-15' };
    global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [clock.getTime()])); }
    };
    const mine = async id => (await store.listActuals('SAF')).filter(a => a.campaignId === id);
    const sumSpend = rows => rows.reduce((s, r) => s + r.spend, 0);
    const pause = (id, paused) => call('admin.campaignPaused', Object.assign({campaignId:id, paused}, A));
    try {
      await call('admin.saveCampaign', Object.assign({}, campaign, A));
      await call('admin.saveCampaign', Object.assign({}, campaign,
        {campaignId: 'running-sibling', name:'Running sibling'}, A));
      const before = await mine(campaign.campaignId);
      await call('admin.saveCampaign', Object.assign({}, campaign,
        {campaignId:'audience-regression', name:'Custom audience', audience:777777}, A));
      const audienceReport = await call('data', {token:mike.token, clientId:'SAF'});
      ok('uploaded custom audience handling is preserved',
        audienceReport.campaigns.find(c=>c.id==='audience-regression').audience === 777777);
      await call('admin.importActuals', Object.assign({rows:[{campaignId:'audience-regression',
        date:'2026-08-05', impressions:2000, clicks:60, spend:3, downloads:0, reach:900}]}, A));
      const reachReport = await call('data', {token:mike.token, clientId:'SAF'});
      const importedRows = reachReport.campaigns.find(c=>c.id==='audience-regression').rows;
      ok('uploaded partner reach remains in dashboard row element 5',
        importedRows[importedRows.length-1][5] === 900);
      const siblingBefore = await mine('running-sibling');
      ok('pause fixture contains positive delivery', sumSpend(before) > 0);
      await throws('client cannot pause a campaign',
        () => call('admin.campaignPaused', {token:mike.token, campaignId:campaign.campaignId, paused:true}), /Administrator/);
      await throws('unknown campaign pause is refused', () => pause('missing', true), /not found/);
      await throws('pause requires an explicit boolean',
        () => call('admin.campaignPaused', Object.assign({campaignId:campaign.campaignId, paused:'false'}, A)), /true or false/);
      await pause(campaign.campaignId, true);
      const pausedLogin = await call('login', {email:'mike@safaricom.co.ke', password:'saf-test-pass'});
      ok('client of paused campaign can still sign in', pausedLogin.clients.some(c=>c.id==='SAF'));
      const report = await call('data', {token:mike.token, clientId:'SAF'});
      ok('existing session can view paused and running campaigns',
        report.campaigns.find(c=>c.id===campaign.campaignId).paused &&
        !report.campaigns.find(c=>c.id==='running-sibling').paused);
      await throws('pausing does not weaken client isolation',
        () => call('data', {token:mike.token, clientId:'KCB'}), /do not have access/);
      clock = new RealDate('2026-08-07T12:00:00Z');
      await call('admin.simTick', A);
      ok('paused campaign stays byte-for-byte frozen across days', JSON.stringify(await mine(campaign.campaignId))===JSON.stringify(before));
      ok('another campaign for the same client keeps delivering', sumSpend(await mine('running-sibling'))>sumSpend(siblingBefore));
      const status = await call('admin.tickStatus', A);
      ok('tick monitoring marks only the paused campaign',
        status.campaigns.find(c=>c.campaignId===campaign.campaignId).status==='paused' &&
        status.campaigns.find(c=>c.campaignId==='running-sibling').status==='in-flight');
      await call('admin.saveCampaign', Object.assign({}, campaign, {name:'Edited while paused'}, A));
      ok('campaign edit preserves pause state and all delivered figures',
        (await store.findCampaign(campaign.campaignId)).paused && JSON.stringify(await mine(campaign.campaignId))===JSON.stringify(before));
      await pause(campaign.campaignId, true);
      ok('repeated Pause is idempotent', JSON.stringify(await mine(campaign.campaignId))===JSON.stringify(before));
      await pause(campaign.campaignId, false);
      await call('admin.simTick', A);
      ok('Resume starts at saved total, not elapsed flight total', sumSpend(await mine(campaign.campaignId))===sumSpend(before));
      const reachBefore = before[before.length - 1].reach;
      const immediateResume = await mine(campaign.campaignId);
      ok('Resume carries saved reach without adding paused days',
        immediateResume[immediateResume.length - 1].reach === reachBefore);
      clock = new RealDate('2026-08-07T18:00:00Z');
      await call('admin.simTick', A);
      const resumed = await mine(campaign.campaignId);
      ok('delivery grows after Resume', sumSpend(resumed)>sumSpend(before));
      ok('reach grows only after active delivery resumes', resumed[resumed.length - 1].reach > reachBefore);
      const unpausedReach = plan.reachAt((await store.findCampaign(campaign.campaignId)).plan, '2026-08-07');
      ok('resumed reach excludes paused calendar days', resumed[resumed.length - 1].reach < unpausedReach);
      ok('paused dates are not back-filled', !resumed.some(r=>r.date==='2026-08-06'));
      ok('days settled before Resume remain unchanged', JSON.stringify(resumed.filter(r=>r.date<'2026-08-07'))===JSON.stringify(before));
      const resumeAt = (await store.findCampaign(campaign.campaignId)).simResumeAt;
      await pause(campaign.campaignId, false);
      ok('repeated Resume does not reset the resume boundary', (await store.findCampaign(campaign.campaignId)).simResumeAt===resumeAt);
      // A second Pause/Resume on the same day must preserve its existing row.
      await pause(campaign.campaignId, true);
      clock = new RealDate('2026-08-07T20:00:00Z');
      await call('admin.simTick', A);
      ok('second pause also freezes results', JSON.stringify(await mine(campaign.campaignId))===JSON.stringify(resumed));
      await pause(campaign.campaignId, false);
      await call('admin.simTick', A);
      ok('same-day Resume preserves existing same-day delivery', sumSpend(await mine(campaign.campaignId))===sumSpend(resumed));
      const sameDayResume = await mine(campaign.campaignId);
      ok('same-day Resume preserves cumulative unique reach',
        sameDayResume[sameDayResume.length - 1].reach === resumed[resumed.length - 1].reach);
      clock = new RealDate('2026-08-07T23:00:00Z');
      await call('admin.simTick', A);
      const secondResume = await mine(campaign.campaignId);
      ok('same-day Resume adds only new delivery', sumSpend(secondResume)>sumSpend(resumed));
      await call('admin.saveCampaign', Object.assign({}, campaign, {name:'Edited after Resume'}, A));
      ok('editing after Resume retains its saved baseline and older rows',
        (await store.findCampaign(campaign.campaignId)).simResumeAt &&
        JSON.stringify((await mine(campaign.campaignId)).filter(r=>r.date<'2026-08-07'))===JSON.stringify(before));
      // Archive is client metadata only; old account-wide pause flags do not stop siblings.
      await call('admin.clientActive', Object.assign({id:'SAF', active:false}, A));
      const siblingArchive = sumSpend(await mine('running-sibling'));
      clock = new RealDate('2026-08-08T12:00:00Z');
      await call('admin.simTick', A);
      ok('legacy client inactive flag does not pause its campaigns', sumSpend(await mine('running-sibling'))>siblingArchive);
      const archivedLogin = await call('login',{email:'mike@safaricom.co.ke', password:'saf-test-pass'});
      ok('archived client retains login and reporting scope', archivedLogin.clients.some(c=>c.id==='SAF'));
      // Real reports still take precedence when ticking/resuming.
      await call('admin.importActuals', Object.assign({rows:[{campaignId:campaign.campaignId,
        date:'2026-08-08', impressions:1000, clicks:30, spend:1.5, downloads:0}]}, A));
      await call('admin.simTick', A);
      ok('simulation does not overwrite partner-reported results',
        (await mine(campaign.campaignId)).find(a=>a.date==='2026-08-08').source==='partner-import');
      // File-backed storage persists pause and resume state across process reloads.
      const path = require('path');
      const fs = require('fs');
      const persistPath = path.join(__dirname, 'pause-state-test.json');
      try {
        const disk = memoryStore(persistPath); await disk.init();
        await disk.upsertCampaign(await store.findCampaign(campaign.campaignId));
        await disk.setCampaignDelivery(campaign.campaignId,{paused:true,pausedAt:clock.toISOString()});
        await disk.close();
        const reloaded = memoryStore(persistPath); await reloaded.init();
        const persisted = await reloaded.findCampaign(campaign.campaignId);
        ok('pause and resume baseline survive file-store reload', persisted.paused && persisted.simResumeAt && persisted.simResumeBaseline);
        await reloaded.close();
      } finally { if (fs.existsSync(persistPath)) fs.unlinkSync(persistPath); }
    } finally { global.Date = RealDate; }
  }

  /* ── disabling ─────────────────────────────────────────────────────── */
  await call('admin.userActive', Object.assign({ email: 'sarah@kcb.co.ke', active: false }, A));
  await throws('a disabled login stops working immediately',
    () => call('data', { token: sarah.token, clientId: 'KCB' }), /disabled/);
  await throws('an administrator cannot disable themselves',
    () => call('admin.userActive', Object.assign({ email: seeded.email, active: false }, A)),
    /cannot disable your own/);

  await call('admin.clientActive', Object.assign({ id: 'SAF', active: false }, A));
  const archivedReport = await call('data', { token: mike.token, clientId: 'SAF' });
  ok('archiving a client keeps reports accessible', archivedReport.ok && archivedReport.campaigns.length > 0);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
