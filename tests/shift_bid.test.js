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
    return Promise.all(people.map(([name, ranking]) => SM.makeBallot(setup, { name, ranking: ranking.split(' ') })));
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

test('ballots survive email quoting, and an out-of-date ballot is explained', async () => {
    const setup = setupFrom();
    const [b] = await ballotsFor(setup, [['Ana', 'A B C']]);
    const quoted = 'Hi boss,\n' + b.text.split('\n').map(l => '> ' + l).join('\r\n') + '\nthanks';
    assert.strictEqual((await SM.parseBallots(setup, quoted)).ballots.length, 1);
    const old = await SM.parseBallots(setup, b.text.replace(/Bid: .*/, 'Bid: AAAA-AAAA-AAAA-AAAA'));
    assert.strictEqual(old.ballots.length, 0);
    assert.match(old.errors[0], /different version of the shift list/);
});

test('matching is optimal, with a price proof, against brute force', () => {
    let state = 7;
    const rand = n => (state = (state * 48271) % 2147483647) % n;
    const ids = ['A', 'B', 'C', 'D'];
    for (let round = 0; round < 300; round++) {
        const shifts = ids.map(id => ({ id, count: 1 + rand(2), priority: 1 + rand(3) }));
        const entries = Array.from({ length: 1 + rand(6) }, (_, i) => {
            const pool = [...ids];
            return { name: 'p' + i, ranking: ids.map(() => pool.splice(rand(pool.length), 1)[0]) };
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
        const [top] = result.text.split('--- DETAILS');
        assert.match(top, /WHO GOT WHAT\nAna: [ABC]\b.* \(choice \d\)/, 'the answers come first, with names');
        assert.match(top, /WHO IS ON EACH SHIFT\nA "Early": /);
        const good = await SM.check('FYI\n' + result.text, ballots[0].text);
        assert.deepStrictEqual(good.problems, [], tie);

        const row = result.text.split('\n').find(l => l.startsWith('Ana |'));
        const forged = await SM.check(result.text.replace(row, row.replace('| A B C |', '| C B A |')), ballots[0].text);
        assert.ok(!forged.ok);

        // Manager reruns honestly on an altered ranking but still lists Ana: recalculation passes, her ranking does not match her ballot.
        const swapped = [{ ...ballots[0], ranking: ['C', 'B', 'A'] }, ballots[1], ballots[2]];
        const rigged = await SM.check((await SM.run(setup, swapped)).text, ballots[0].text);
        assert.match(rigged.problems.join(), /ranking listed for Ana \(C B A\) is different from your ballot \(A B C\)/);

        const without = await SM.check((await SM.run(setupFrom(`TIE RULE: ${tie}\n${SETUP}\nORDER:\nCy\nBo\n`), ballots.slice(1))).text, ballots[0].text);
        assert.deepStrictEqual(without.problems, ['Ana is not listed in these results.']);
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
    const entries = Array.from({ length: 200 }, (_, i) => ({ name: 'p' + i, ranking: ids.map((_, k) => ids[(k + (i % 3)) % 10]) }));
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

test('smart punctuation in a name is tidied; wrapped rankings are read', async () => {
    const setup = setupFrom(SMALL);
    for (const name of ['Robert “Bob” Smith', 'Jean–Luc', 'O’Neil']) {
        const ballot = await ballotFor(setup, name);
        const got = await SM.parseBallots(setup, ballot.text.replace('A B', 'A\nB'));
        assert.deepStrictEqual([got.errors, got.ballots.length], [[], 1], name);
    }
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
    const result = SM.solve(setup, [{ name: 'p', ranking: ['B', 'A'] }, { name: 'q', ranking: ['B', 'A'] }]);
    assert.deepStrictEqual([result.total, result.proof.columns.length, result.empty.map(e => e.openings)], [2, 4, [500, 498]]);
});

test('an oversized link is refused; spreadsheet formulas are defused after semicolons too', async () => {
    const zlib = require('node:zlib');
    await assert.rejects(SM.decodeLink('v1.' + zlib.deflateRawSync(Buffer.alloc(5e6, 32)).toString('base64url')));
    const setup = setupFrom(SMALL), ballots = [await ballotFor(setup, 'x;=1+1')];
    assert.match(SM.assignmentsCsv(setup, ballots, await SM.run(setup, ballots)), /"x;'=1\+1"/);
});

test('hand-edited rankings: forgiving forms are read, and anything else says what is wrong', async () => {
    const setup = setupFrom(SMALL + 'SHIFT C\n Wed 9a-5p\n');
    const b = await ballotFor(setup, 'Ann', '', ['A', 'B', 'C']);
    for (const edit of ['C B A', 'CBA', 'c, b, a', 'C>B>A']) {
        const got = await SM.parseBallots(setup, b.text.replace('A B C', edit));
        assert.deepStrictEqual([got.errors, got.ballots[0].ranking.join('')], [[], 'CBA'], edit);
    }
    const bad = await SM.parseBallots(setup, b.text.replace('A B C', 'A A D'));
    assert.match(bad.errors[0], /says "A A D".*Missing: B C\. Not a shift: D\. Listed twice: A\./);
    assert.match((await SM.parseBallots(setup, b.text.replace('Ranking (best first)', 'Rank'))).errors[0], /no "Ranking \(best first\):" line/);
});

const block = (kind, sent, lines) => `--- MANAGER ${kind} ---\nName: ${sent.name}\nEmployee ID: ${sent.id || ''}\nRanking (best first): ${sent.ranking}\n${lines.join('\n')}\n--- END ---`;

test('name twins: told apart by ID automatically; without IDs the manager is asked, with hints', async () => {
    const setup = setupFrom(SMALL);
    const a = await ballotFor(setup, 'Ann Lee', '1001'), b = await ballotFor(setup, 'ann lee', '1002', ['B', 'A']);
    const twins = await SM.parseBallots(setup, a.text + b.text);
    assert.deepStrictEqual([twins.attention.length, twins.ballots.map(x => x.label)], [0, ['Ann Lee (ID 1001)', 'ann lee (ID 1002)']]);
    const result = await SM.run(setup, twins.ballots);
    assert.match(result.text, /^Ann Lee \(ID 1001\) \| A B \|/m);
    assert.deepStrictEqual((await SM.check(result.text, a.text)).problems, []);

    const plain = [await ballotFor(setup, 'Ann Lee'), await ballotFor(setup, 'Ann Lee', '', ['B', 'A']), await ballotFor(setup, 'Bo')];
    const open = await SM.parseBallots(setup, plain.map(x => x.text).join('\n'));
    assert.deepStrictEqual([open.ballots.map(x => x.name), open.attention.map(x => x.kind), open.attention[0].entries.length], [['Bo'], ['twins'], 2]);
    assert.match(open.attention[0].hint, /Name twins are common.*send their ballot again with their ID/);
    assert.match(open.conflicts[0], /2 ballots with the name Ann Lee/);
    const mixed = await SM.parseBallots(setup, (await ballotFor(setup, 'Ann Lee', '7')).text + plain[1].text);
    assert.deepStrictEqual([mixed.attention[0].kind, mixed.attention[0].canConfirm], ['mixed', true]);
    const confirmed = await SM.parseBallots(setup, (await ballotFor(setup, 'Ann Lee', '7')).text + plain[1].text + block('CORRECTION', { name: 'Ann Lee', ranking: 'A B', id: '7' }, ['Count as name: Ann Lee', 'Count as employee ID: 7', 'Reason: different people']));
    assert.deepStrictEqual([confirmed.attention.length, confirmed.ballots.map(x => x.label)], [0, ['Ann Lee (ID 7)', 'Ann Lee']]);
    const sameId = await SM.parseBallots(setup, (await ballotFor(setup, 'Ann Lee', '7')).text + (await ballotFor(setup, 'Ann Lee', '7', ['B', 'A'])).text);
    assert.strictEqual(sameId.attention[0].kind, 'same-id');
    const same = await SM.parseBallots(setup, plain[0].text + plain[0].text);
    assert.deepStrictEqual([same.attention[0].kind, same.attention[0].entries.map(e => e.copy)], ['identical', [1, 2]]);
});

test('the manager corrects names and IDs, or leaves ballots out; every change is printed and checkable', async () => {
    const setup = setupFrom(SMALL + 'SHIFT C\n Wed 9a-5p\n');
    const one = await ballotFor(setup, 'Ann Lee', '', ['A', 'B', 'C']), two = await ballotFor(setup, 'Ann Lee', '', ['B', 'A', 'C']), bo = await ballotFor(setup, 'Bo', '', ['A', 'B', 'C']);
    const pasted = [one, two, bo].map(x => x.text).join('\n');
    const sentTwo = { name: 'Ann Lee', ranking: 'B A C' };

    // Paper trail says the second Ann Lee is a different person, ID 1042: correct her ID, both ballots count.
    const fixed = await SM.parseBallots(setup, pasted + '\n' + block('CORRECTION', sentTwo, ['Count as name: Ann Lee', 'Count as employee ID: 1042', 'Reason: the sales Ann; confirmed by phone']));
    assert.deepStrictEqual([fixed.attention.length, fixed.ballots.map(x => x.label)], [0, ['Ann Lee', 'Ann Lee (ID 1042)', 'Bo']]);
    assert.match(fixed.changes[0], /^Ballot from Ann Lee \(no ID\), ranking B A C: counted as "Ann Lee \(ID 1042\)" \(name Ann Lee, ID 1042\)\. Reason: the sales Ann/);
    const result = await SM.run(setup, fixed.ballots, fixed.changes);
    assert.match(result.text.split('--- DETAILS')[0], /CHANGES THE MANAGER MADE TO BALLOTS\n- Ballot from Ann Lee \(no ID\), ranking B A C: counted as/);
    assert.match(SM.auditReport(setup, fixed.ballots, result), /== 2b\. Changes the manager made to ballots ==\n- Ballot from Ann Lee/);
    // The corrected person's own check finds her ballot and says what happened.
    const mine = await SM.check(result.text, two.text);
    assert.deepStrictEqual([mine.problems, mine.notes.length], [[], 1]);
    assert.match(mine.notes[0], /corrected the name or ID.*Ann Lee \(ID 1042\)/);

    // Or: the first one was a re-send, so leave it out. The other Ann's check explains why her ranking is not the one listed.
    const aside = await SM.parseBallots(setup, pasted + '\n' + block('SET ASIDE', { name: 'Ann Lee', ranking: 'A B C' }, ['Reason: she re-sent']));
    assert.strictEqual(aside.attention.length, 0);
    assert.deepStrictEqual(aside.ballots.map(x => x.name), ['Ann Lee', 'Bo']);
    assert.strictEqual(aside.ballots[0].ranking.join(''), 'BAC');
    const asideResult = await SM.run(setup, aside.ballots, aside.changes);
    const skipped = await SM.check(asideResult.text, one.text);
    assert.match(skipped.problems.join(' | '), /The results say this ballot was not counted: Ballot from Ann Lee \(no ID\), ranking A B C: not counted\. Reason: she re-sent/);

    // Identical copies: one is counted once, and a later change can be undone by counting it again.
    const dup = [bo, bo].map(x => x.text).join('\n');
    const once = await SM.parseBallots(setup, dup + '\n' + block('SET ASIDE', { name: 'Bo', ranking: 'A B C' }, ['Copy: 2', 'Reason: identical ballot received more than once']));
    assert.deepStrictEqual([once.attention.length, once.ballots.length], [0, 1]);
    assert.match(once.changes[0], /ranking A B C, copy 2: not counted/);
    const again = await SM.parseBallots(setup, dup + '\n' + block('SET ASIDE', { name: 'Bo', ranking: 'A B C' }, ['Copy: 2', 'Reason: x']) + '\n' + block('CORRECTION', { name: 'Bo', ranking: 'A B C' }, ['Copy: 2', 'Count as name: Bo', 'Count as employee ID:', 'Reason: counted again']));
    assert.strictEqual(again.attention[0].kind, 'identical');

    // A change that no longer matches anything is reported, not silently applied.
    const stale = await SM.parseBallots(setup, bo.text + block('SET ASIDE', { name: 'Zed', ranking: 'A B C' }, ['Reason: x']));
    assert.match(stale.notices[0], /from Zed no longer matches any ballot/);
});

test('hints: older versions of the shift list, and unreadable ballots', async () => {
    const setup = setupFrom(SMALL), other = setupFrom(SMALL.replace('SHIFT B', 'SHIFT B "Renamed"'));
    const good = await ballotFor(setup, 'Bo'), old = await ballotFor(other, 'Cy');
    const some = await SM.parseBallots(setup, [good, good, good, old].map(x => x.text).join('\n'));
    assert.match(some.hints.join(' '), /1 ballot was made from an older version.*rank again from the latest link/);
    const most = await SM.parseBallots(setup, old.text + (await ballotFor(other, 'Di')).text + good.text);
    assert.match(most.hints.join(' '), /Send a new invitation to everyone/);
    assert.match((await SM.parseBallots(setup, good.text.replace('A B', '3 2'))).hints.join(' '), /send it again straight from the app/);
    const roster = setupFrom(SMALL + 'ROSTER:\nBo | 7\nCy | 8');
    assert.match(SM.rosterCheck(roster, [await ballotFor(roster, 'Bob', '7')]).join(' '), /correct it below/);
});

test('sets: a set stays one set while it is edited, and is marked done only when nothing is left to decide', async () => {
    const setup = setupFrom(SMALL);
    const anns = [await ballotFor(setup, 'Ann', '', ['A', 'B']), await ballotFor(setup, 'Ann', '', ['B', 'A'])];
    const bo = await ballotFor(setup, 'Bo'), pasted = [...anns, bo].map(x => x.text).join('\n');
    const open = await SM.parseBallots(setup, pasted);
    assert.deepStrictEqual(open.sets.map(s => [s.needsDecision, s.done, s.entries.length]), [[true, false, 2]]);
    // Only one of the two gets an ID: the set is still one set, and it is not done.
    const half = await SM.parseBallots(setup, pasted + '\n' + block('CORRECTION', { name: 'Ann', ranking: 'A B' }, ['Count as name: Ann', 'Count as employee ID: 1', 'Reason: x']));
    assert.deepStrictEqual([half.sets.length, half.sets[0].entries.length], [1, 2]);
    // Both corrected: done, and the ballots read table still lists both.
    const both = await SM.parseBallots(setup, pasted + '\n' + block('CORRECTION', { name: 'Ann', ranking: 'A B' }, ['Count as name: Ann', 'Count as employee ID: 1', 'Reason: x'])
        + '\n' + block('CORRECTION', { name: 'Ann', ranking: 'B A' }, ['Count as name: Ann', 'Count as employee ID: 2', 'Reason: x']));
    assert.deepStrictEqual([both.sets[0].done, both.sets[0].needsDecision, both.received.length], [true, false, 3]);
    // People told apart by ID with no edits are an automatic set, not one that needs anything.
    const auto = await SM.parseBallots(setup, (await ballotFor(setup, 'Cy', '1')).text + (await ballotFor(setup, 'Cy', '2')).text);
    assert.deepStrictEqual([auto.sets[0].auto, auto.sets[0].needsDecision], [true, false]);
});

test('names and IDs appear together in the results, messages, audit and CSVs, never in the invitation', async () => {
    const setup = setupFrom(SMALL + 'ROSTER:\nAnn Lee | 1042 | ann@x.com\nBo Chen | 2001');
    const ballots = [await ballotFor(setup, 'Ann Lee', '1042'), await ballotFor(setup, 'Bo Chen', '2001', ['B', 'A']), await ballotFor(setup, 'Cy Diaz')]
        .map(b => b);
    const result = await SM.run(setup, (await SM.parseBallots(setup, ballots.map(b => b.text).join('\n'))).ballots.slice(0, 2));
    const top = result.text.split('--- DETAILS')[0];
    assert.match(top, /^Ann Lee \(ID 1042\): [AB]\b/m);
    assert.match(top, /^[AB]\b.*: .*Bo Chen \(ID 2001\)|: Bo Chen \(ID 2001\)/m);
    assert.match(result.text, /^Ann Lee \(ID 1042\) \| A B \| /m);
    const kept = (await SM.parseBallots(setup, ballots.map(b => b.text).join('\n'))).ballots;
    const full = await SM.run(setup, kept.slice(0, 2));
    assert.match(SM.messages(setup, kept.slice(0, 2), full)[0].text, /Hi Ann Lee,[\s\S]*Counted as: Ann Lee \(ID 1042\)/);
    assert.match(SM.auditReport(setup, kept.slice(0, 2), full), /Ann Lee \(ID 1042\): shift/);
    assert.match(SM.proofCsv(kept.slice(0, 2), full), /Ann Lee \(ID 1042\)|Bo Chen \(ID 2001\)/);
    assert.match(SM.assignmentsCsv(setup, kept.slice(0, 2), full), /Ann Lee,1042,ann@x\.com/);
    assert.deepStrictEqual((await SM.check(full.text, ballots[0].text)).problems, []);
    assert.ok(!/Ann|Bo|1042|2001/.test(SM.publicText(setup)), 'invitation text has no people');
});
