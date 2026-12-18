// Run: node --test tests/shift_bid.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'shift_bid.html'), 'utf8');
const source = /<script id="engine">([\s\S]*?)<\/script>/.exec(html)[1];
const mod = { exports: {} };
new Function('module', source)(mod);
const SM = mod.exports;

const SETUP = `SHIFT BID: Support floor
TIMEZONE: America/Chicago
STARTS: 2027-01-04

SHIFT A "Early" x2 priority 1
  M-F 7a-330p lunch 11:00 30m break 9:00a 15m
SHIFT B x1 priority 2
  Week 1: Tue-Sat 12:00-20:30
  Week 2: Sun-Thu 12:00-20:30
SHIFT C "Overnight" x1 priority 3
  Fri Sat Sun 22:00-06:30
`;

function setupFrom(text = SETUP) {
    const { setup, errors } = SM.parseSetup(text);
    assert.deepStrictEqual(errors, []);
    return setup;
}
async function ballotsFor(setup, people) {
    return Promise.all(people.map(([name, ranking], i) => SM.makeBallot(setup, { name, ranking: ranking.split(' '), word: 'w' + i })));
}

test('normalised text reads back the same', () => {
    const setup = setupFrom();
    const again = setupFrom(SM.publicText(setup));
    assert.strictEqual(SM.publicText(again), SM.publicText(setup));
});

test('ambiguous or unknown input is refused, not guessed', () => {
    for (const line of ['Mon-Fri 9-5', 'Mon-Fri 09:00-17:00 flexible', 'Someday 09:00-17:00']) {
        const { errors } = SM.parseSetup(`TIMEZONE: UTC\nSHIFT A\n${line}`);
        assert.ok(errors.some(e => e.startsWith('Line 3')), line);
    }
    assert.ok(SM.parseSetup('TIMEZONE: Mars/Olympus\nSHIFT A\nMon 09:00-10:00').errors.length);
});

test('employee text never contains the roster or order', () => {
    const setup = setupFrom(SETUP + '\nROSTER:\nPriya\n\nORDER:\nSam\n');
    assert.ok(!/Priya|Sam\b|ROSTER|^ORDER:/m.test(SM.publicText(setup)));
});

test('ballots survive email quoting, and tampering is caught', async () => {
    const setup = setupFrom();
    const [b] = await ballotsFor(setup, [['Ana', 'A B C']]);
    const quoted = 'Hi boss,\n' + b.text.split('\n').map(l => '> ' + l).join('\r\n') + '\nthanks';
    assert.strictEqual((await SM.parseBallots(setup, quoted)).ballots.length, 1);
    const edited = await SM.parseBallots(setup, b.text.replace('A B C', 'C B A'));
    assert.strictEqual(edited.ballots.length, 0);
    assert.match(edited.errors[0], /changed/);
});

test('matching is optimal, with a price proof, against brute force', () => {
    let state = 7;
    const rand = n => (state = (state * 48271) % 2147483647) % n;
    const ids = ['A', 'B', 'C', 'D'];
    for (let round = 0; round < 300; round++) {
        const shifts = ids.map(id => ({ id, count: 1 + rand(2), priority: 1 + rand(3) }));
        const entries = Array.from({ length: 1 + rand(6) }, (_, i) => {
            const pool = [...ids];
            return { code: 'p' + i, ranking: ids.map(() => pool.splice(rand(pool.length), 1)[0]) };
        });
        if (entries.length > shifts.reduce((t, s) => t + s.count, 0)) continue;
        for (const tie of ['lottery', 'spread']) {
            const result = SM.solve({ shifts, tie }, entries);
            // Brute force: every allowed assignment, ordered by (total, [squares], choices in draw order).
            const slots = shifts.flatMap(s => Array(s.count).fill(s));
            const columns = result.proof.columns;
            let best = null;
            const walk = (i, used, picks) => {
                if (i === entries.length) {
                    const empty = slots.filter((_, j) => !used.has(j));
                    const worstFilled = Math.max(...slots.filter((_, j) => used.has(j)).map(s => s.priority));
                    if (empty.some(s => s.priority < worstFilled)) return;
                    const total = picks.reduce((a, b) => a + b, 0);
                    const key = [total, tie === 'spread' ? picks.reduce((a, b) => a + b * b, 0) : 0, ...picks];
                    const diff = best && key.findIndex((v, k) => v !== best[k]);
                    if (!best || (diff >= 0 && key[diff] < best[diff])) best = key;
                    return;
                }
                slots.forEach((s, j) => {
                    if (!used.has(j)) walk(i + 1, new Set([...used, j]), [...picks, entries[i].ranking.indexOf(s.id) + 1]);
                });
            };
            walk(0, new Set(), []);
            assert.deepStrictEqual(result.assignments.map(a => a.choice), best.slice(2), `round ${round} ${tie}`);
            const { costs, rowPrice, columnPrice, lowestTotal } = result.proof;
            costs.forEach((row, i) => row.forEach((c, j) => assert.ok(rowPrice[i] + columnPrice[j] <= c)));
            assert.strictEqual([...rowPrice, ...columnPrice].reduce((a, b) => a + b, 0), lowestTotal);
            assert.strictEqual(columns.length, costs.length);
        }
    }
});

test('results check out, and edits by the manager are detected', async () => {
    for (const tie of ['lottery', 'spread', 'order']) {
        const setup = setupFrom(`TIE RULE: ${tie}\n${SETUP}\nORDER:\nCy\nBo\nAna\n`);
        const ballots = await ballotsFor(setup, [['Ana', 'A B C'], ['Bo', 'A B C'], ['Cy', 'A C B']]);
        const result = await SM.run(setup, ballots);
        assert.ok(!/Ana|\bBo\b|\bCy\b/.test(result.text), 'no names in group results');
        const good = await SM.check('FYI\n' + result.text, ballots[0].text);
        assert.deepStrictEqual(good.problems, [], tie);

        const row = result.text.split('\n').find(l => l.startsWith(ballots[0].code));
        const forged = await SM.check(result.text.replace(row, row.replace('| A B C |', '| C B A |')), ballots[0].text);
        assert.ok(!forged.ok);

        // Manager reruns honestly on an altered ranking but keeps Ana's code: recalculation passes, her ranking does not.
        const swapped = [{ ...ballots[0], ranking: ['C', 'B', 'A'] }, ballots[1], ballots[2]];
        const rigged = await SM.check((await SM.run(setup, swapped)).text, ballots[0].text);
        assert.deepStrictEqual(rigged.problems, ['Your ranking was changed.']);

        const without = await SM.check((await SM.run(setupFrom(`TIE RULE: ${tie}\n${SETUP}\nORDER:\nCy\nBo\n`), ballots.slice(1))).text, ballots[0].text);
        assert.deepStrictEqual(without.problems, ['Your ballot is not in these results.']);
    }
});

test('an untitled bid can still be checked', async () => {
    const setup = setupFrom('TIMEZONE: UTC\nSHIFT A\nMon 09:00-10:00');
    const ballots = await ballotsFor(setup, [['Ana', 'A']]);
    const { text } = await SM.run(setup, ballots);
    assert.deepStrictEqual((await SM.check(text, ballots[0].text)).problems, []);
});

test('more people than openings needs a stated rule', async () => {
    const text = 'TIMEZONE: UTC\nSHIFT A\nMon 09:00-10:00\nSHIFT B\nTue 09:00-10:00';
    const people = [['Ana', 'A B'], ['Bo', 'A B'], ['Cy', 'A B']];
    const bare = setupFrom(text);
    await assert.rejects(SM.run(bare, await ballotsFor(bare, people)), /UNASSIGNED/);
    const ruled = setupFrom('UNASSIGNED: lottery\n' + text);
    const result = await SM.run(ruled, await ballotsFor(ruled, people));
    assert.strictEqual(result.assignments.filter(a => !a.shift).length, 1);
});

test('200 people finishes quickly', () => {
    const ids = Array.from({ length: 10 }, (_, i) => 'S' + i);
    const shifts = ids.map(id => ({ id, count: 20, priority: 1 }));
    const entries = Array.from({ length: 200 }, (_, i) => ({ code: 'p' + i, ranking: ids.map((_, k) => ids[(k + (i % 3)) % 10]) }));
    const started = Date.now();
    SM.solve({ shifts, tie: 'lottery' }, entries);
    console.log(`200 people: ${Date.now() - started} ms`);
});

test('roster problems are reported', async () => {
    const setup = setupFrom(SETUP + '\nROSTER:\nSmith, John\nAna Lopez | E1 | ana@example.com\nBo,E2\n');
    const ballots = await Promise.all([['Smith, John', ''], ['Ana Lopez', 'E9'], ['Zed', '']]
        .map(([name, employeeId]) => SM.makeBallot(setup, { name, employeeId, ranking: ['A', 'B', 'C'] })));
    const problems = SM.rosterCheck(setup, ballots).join('\n');
    assert.ok(!/Smith/.test(problems));
    assert.match(problems, /ID on ballot "E9"/);
    assert.match(problems, /Zed: not found/);
    assert.match(problems, /Bo: on the roster, no ballot/);
});

test('reports, messages and CSVs carry the result', async () => {
    const setup = setupFrom();
    const ballots = await ballotsFor(setup, [['=HYPERLINK(1)', 'A B C'], ['Bo', 'B A C']]);
    const result = await SM.run(setup, ballots);
    assert.match(SM.auditReport(setup, ballots, result), /Total of choice numbers: 3/);
    assert.match(SM.messages(setup, ballots, result).find(m => m.name === 'Bo').text, /your 2nd choice/);
    assert.match(SM.assignmentsCsv(setup, ballots, result), /\n'=HYPERLINK\(1\),/);
    assert.match(SM.proofCsv(ballots, result), /column_price/);
});

test('links carry exactly the public text', async () => {
    const setup = setupFrom(SETUP + '\nROSTER:\nPriya\n');
    assert.strictEqual(await SM.decodeLink(await SM.encodeLink(setup)), SM.publicText(setup));
});

test('time zone conversion handles day changes, collisions and daylight saving', () => {
    const setup = setupFrom();
    const night = setup.shifts[2];
    assert.strictEqual(SM.zoneDifference(setup, 'America/Chicago').same, true);
    assert.strictEqual(SM.zoneDifference(setup, 'Europe/London').varies, true);
    const london = SM.localWeeks(setup, night, 'Europe/London');
    // Fri-Sun 22:00 Chicago is Sat, Sun and (wrapping) Mon 04:00 in London.
    assert.deepStrictEqual(london[0].map(list => list.map(d => d.start / 60)), [[4], [], [], [], [], [4], [4]]);
    // Two work days landing on one local day are both kept.
    const two = setupFrom('TIMEZONE: UTC\nSHIFT A\nMon 23:00-23:30 lunch 23:10 10m\nTue 09:00-10:00');
    const shifted = SM.localWeeks(two, two.shifts[0], 'Etc/GMT-2');
    assert.strictEqual(shifted[0][1].length, 2);
    assert.strictEqual(shifted[0][1][0].pauses[0].at, 70);
});

test('the security policy and published hash match the page', () => {
    const { stamp, fileHash } = require('../tools/stamp_shift_bid.js');
    const lf = html.replace(/\r\n/g, '\n');
    assert.strictEqual(stamp(lf), lf, 'run: node tools/stamp_shift_bid.js');
    assert.strictEqual(fs.readFileSync(path.join(__dirname, '..', 'shift_bid.sha256.txt'), 'utf8').trim(), fileHash(lf).trim());
    assert.ok(!/<(script|link|img|iframe)[^>]+(src|href)="https?:/i.test(lf), 'no external resources');
    assert.ok(!/fetch\(|XMLHttpRequest|WebSocket|sendBeacon|localStorage|sessionStorage|indexedDB|document\.cookie|innerHTML/.test([...lf.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('')));
});

test('any number of lunches and breaks, kept in time order, including overnight', () => {
    const text = 'TIMEZONE: UTC\nSHIFT A\nMon 20:00-08:00 break 05:00 15m lunch 00:00 30m break 22:00 15m, lunch 04:00 30m';
    const setup = setupFrom(text);
    assert.deepStrictEqual(SM.shiftLines(setup.shifts[0])[0],
        'Mon 20:00-08:00 break 22:00 15m lunch 00:00 30m lunch 04:00 30m break 05:00 15m');
    assert.strictEqual(SM.publicText(setupFrom(SM.publicText(setup))), SM.publicText(setup));
});

test('incoherent lunches and breaks are warned about, sensible ones are not', () => {
    const warn = line => SM.shiftWarnings(setupFrom('TIMEZONE: UTC\nSHIFT A\n' + line).shifts[0]).join(' | ');
    assert.strictEqual(warn('Mon 09:00-17:00 lunch 12:00 30m break 12:30 15m break 16:45 15m'), '');
    assert.strictEqual(warn('Mon 22:00-06:00 lunch 02:00 30m'), '');
    assert.match(warn('Mon 09:00-17:00 break 08:45 15m'), /outside/);
    assert.match(warn('Mon 09:00-17:00 lunch 01:00 30m'), /outside/);
    assert.match(warn('Mon 09:00-17:00 lunch 16:45 30m'), /past the end/);
    assert.match(warn('Mon 09:00-17:00 lunch 12:00 60m break 12:15 15m break 12:45 15m'), /12:15.*overlaps.*12:45.*overlaps/);
    assert.match(warn('Mon,Tue 17:00-09:30'), /over 16 hours.*Mon, Tue/);
});

/* ─── Regressions from the adversarial review ─── */
const SMALL = 'TIMEZONE: UTC\nSHIFT A\n Mon 09:00-17:00\nSHIFT B\n Tue 09:00-17:00\n';
const ballotFor = (setup, name, employeeId = '', ranking = ['A', 'B']) => SM.makeBallot(setup, { name, employeeId, ranking });

test('object property names are not day names (one of them used to hang the page)', () => {
    for (const word of ['constructor', 'mon-__proto__', 'tostring-fri']) {
        assert.strictEqual(SM.parseSetup(`TIMEZONE: UTC\nSHIFT A\n Mon 9a-5p\n ${word} 09:00-17:00`).errors.length, 1);
    }
});

test('a whole week off is a valid part of a rotation', () => {
    const setup = setupFrom('TIMEZONE: UTC\nSHIFT A\n Week 1: Mon-Fri 09:00-17:00\n Week 2: Mon-Sun off');
    assert.strictEqual(SM.publicText(setupFrom(SM.publicText(setup))), SM.publicText(setup));
});

test('zone names are kept as written, so browsers agree on the bid ID', () => {
    for (const zone of ['Asia/Kolkata', 'Asia/Calcutta', 'Europe/Kyiv', 'US/Central']) {
        assert.strictEqual(setupFrom(`TIMEZONE: ${zone}\nSHIFT A\n Mon 9a-5p`).timezone, zone);
    }
});

test('out-of-range numbers, impossible dates and huge input are refused', () => {
    for (const extra of ['STARTS: 2027-02-31', 'SHIFT C priority 99999999999999999999\n Mon 9a-5p',
        'SHIFT C\n Mon 9a-5p lunch 12:00 99999999999999999999m', '# ' + 'x'.repeat(2000)]) {
        assert.ok(SM.parseSetup(SMALL + extra).errors.length, extra.slice(0, 40));
    }
});

test('smart punctuation in a name does not make a ballot look altered; wrapped rankings are read', async () => {
    const setup = setupFrom(SMALL);
    for (const name of ['Robert “Bob” Smith', 'Jean–Luc', 'O’Neil']) {
        const ballot = await ballotFor(setup, name);
        const got = await SM.parseBallots(setup, ballot.text.replace('A B', 'A\nB'));
        assert.deepStrictEqual([got.errors, got.ballots.length], [[], 1], name);
    }
});

test('one person with two different ballots: neither counts, whichever came first', async () => {
    const setup = setupFrom(SMALL);
    const real = await ballotFor(setup, 'Ann', '7'), fake = await ballotFor(setup, 'ann\u200b', '7', ['B', 'A']);
    for (const paste of [[real, fake], [fake, real]]) {
        const got = await SM.parseBallots(setup, paste.map(b => b.text).join('\n'));
        assert.deepStrictEqual([got.ballots.length, got.conflicts.length], [0, 1]);
    }
    assert.strictEqual((await SM.parseBallots(setup, real.text + '\n' + real.text)).ballots.length, 1);
    assert.match(SM.rosterCheck(setup, [real, await ballotFor(setup, 'Ann')]).join(), /Two ballots are named/);
});

test('rosters pasted from a spreadsheet, "Last, First, ID", and people called Shift', async () => {
    for (const [line, name, id] of [['Ann Lee\t1001\ta@x.com', 'Ann Lee', '1001'], ['Smith, John, 1234', 'Smith, John', '1234'], ['Shift Lee', 'Shift Lee', '']]) {
        const setup = setupFrom(SMALL + 'ROSTER:\n' + line);
        assert.deepStrictEqual(SM.rosterCheck(setup, [await ballotFor(setup, name, id)]), [], line);
    }
});

test('check: a fake result code above the results is ignored, and a quoted invitation is tolerated', async () => {
    const setup = setupFrom(SMALL);
    const mine = await ballotFor(setup, 'Ann'), result = await SM.run(setup, [mine, await ballotFor(setup, 'Bo')]);
    const real = /^Result code: (.*)$/m.exec(result.text)[1];
    const paste = `FYI Result code: AAAA-BBBB\nResult code: CCCC\n--- SHIFTS ---\n${SM.publicText(setup)}\n--- END SHIFTS ---\n${result.text}`;
    const outcome = await SM.check(paste, mine.text);
    assert.deepStrictEqual([outcome.ok, outcome.code], [true, real]);
});

test('extra openings do not slow the match or change the answer', () => {
    const setup = setupFrom('TIMEZONE: UTC\nSHIFT A x500\n Mon 9a-5p\nSHIFT B x500\n Tue 9a-5p');
    const result = SM.solve(setup, [{ code: 'p', ranking: ['B', 'A'] }, { code: 'q', ranking: ['B', 'A'] }]);
    assert.deepStrictEqual([result.total, result.proof.columns.length, result.empty.map(e => e.openings)], [2, 4, [500, 498]]);
});

test('an oversized link is refused; spreadsheet formulas are defused after semicolons too', async () => {
    const zlib = require('node:zlib');
    await assert.rejects(SM.decodeLink('v1.' + zlib.deflateRawSync(Buffer.alloc(5e6, 32)).toString('base64url')));
    const setup = setupFrom(SMALL), ballots = [await ballotFor(setup, 'x;=1+1')];
    assert.match(SM.assignmentsCsv(setup, ballots, await SM.run(setup, ballots)), /"x;'=1\+1"/);
});
