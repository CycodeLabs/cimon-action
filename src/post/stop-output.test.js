import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { StopOutput, MAX_LINE_CHARS, MAX_KEPT_CHARS, formatBytes } from './stop-output.js';
import {
    SBOM_MARKERS,
    parseSBOMEntries,
    parseSBOMDiagnosis,
    isSBOMEnabled,
} from './sbom-summary.js';

// The longest string V8 can build. The post step used to append the whole
// stop output to one string, which throws "Invalid string length" past it.
const V8_MAX_STRING_LENGTH = 2 ** 29 - 24;

// What the post step did before StopOutput: append every chunk to a string.
function accumulate(chunks) {
    let output = '';
    for (const chunk of chunks) output += chunk.toString();
    return output;
}

function parse(output) {
    return {
        entries: parseSBOMEntries(output),
        diagnosis: parseSBOMDiagnosis(output),
        enabled: isSBOMEnabled(output),
    };
}

function collect(chunks, options = {}) {
    const out = new StopOutput(options);
    for (const chunk of chunks) out.append(chunk);
    out.end();
    return out;
}

// Deterministic chunking, so a failure can be reproduced.
function mulberry32(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function chunkings(text) {
    const bytes = Buffer.from(text);
    const result = [
        ['one chunk', [bytes]],
        ['one byte per chunk', [...bytes].map((b) => Buffer.from([b]))],
    ];
    for (const seed of [1, 2, 3, 42]) {
        const random = mulberry32(seed);
        const chunks = [];
        for (let i = 0; i < bytes.length; ) {
            const size = 1 + Math.floor(random() * 40);
            chunks.push(bytes.subarray(i, i + size));
            i += size;
        }
        result.push([`random chunks (seed ${seed})`, chunks]);
    }
    return result;
}

const sbomLine = (n, extra = {}) =>
    JSON.stringify({
        level: 'info',
        msg: 'SBOM files written',
        cyclonedx: `/build/app${n}/sbom.cdx.json`,
        spdx: `/build/app${n}/sbom.spdx.json`,
        components: n,
        relationships: n * 2,
        artifacts: 1,
        ...extra,
    });

const diagnosisLines = [
    JSON.stringify({
        level: 'info',
        buildSystem: 'cmake',
        dir: 'D:\\a\\build',
        outcome: 'linked nothing',
        detail: 'no linker ran: the build was up to date, or only configured',
        message: 'SBOM diagnosis: build',
    }),
    JSON.stringify({
        level: 'warn',
        examples: ['link in C:\\x (outside the CI job: no CI variables in its environment); started by WmiPrvSE'],
        message: 'SBOM diagnosis: linker runs',
    }),
    JSON.stringify({
        level: 'warn',
        sbomsWritten: 0,
        hint: 'no build got an SBOM: cmake build in D:\\a\\build: linked nothing',
        message: 'SBOM diagnosis',
    }),
];

// Stop outputs like the ones in sbom-summary.test.js, which together reach
// every branch of the three parsers.
const outputs = {
    'empty output': '',
    'only newlines': '\n\n\n',
    'no SBOM markers': [
        '{"level":"info","msg":"Cimon agent stopping"}',
        '{"level":"info","msg":"Shutdown complete"}',
    ].join('\n'),
    'older cimon without SBOM support': `{"level":"info","time":"2024-06-01T12:00:00Z","msg":"Agent stopping"}
{"level":"info","time":"2024-06-01T12:00:01Z","msg":"eBPF programs detached"}
{"level":"info","time":"2024-06-01T12:00:02Z","msg":"Reports sent successfully","reports":3}
{"level":"info","time":"2024-06-01T12:00:03Z","msg":"Cimon agent stopped"}`,
    'marker in a non-JSON line': 'This line mentions "SBOM files written" but is not JSON',
    'one SBOM entry without a trailing newline': sbomLine(42),
    'SBOM entry without stats': JSON.stringify({
        level: 'info',
        msg: 'SBOM files written',
        cyclonedx: '/build/sbom.cdx.json',
        spdx: '/build/sbom.spdx.json',
    }),
    'SBOM entry with only CycloneDX': JSON.stringify({ msg: 'SBOM files written', cyclonedx: '/a.cdx.json' }),
    'SBOM marker without files': JSON.stringify({ level: 'info', msg: 'SBOM files written', count: 0 }),
    'multi-project build': [
        '{"level":"info","msg":"Starting SBOM generation"}',
        sbomLine(10),
        sbomLine(20),
    ].join('\n'),
    'mixed valid and invalid lines': [
        'not json at all',
        sbomLine(5),
        'another "SBOM files written" non-json line',
        '{"level":"info","msg":"unrelated log"}',
    ].join('\n'),
    'CRLF line endings': [sbomLine(1), '{"msg":"other"}', ...diagnosisLines].join('\r\n') + '\r\n',
    'SBOM generation marker': '{"msg":"SBOM generation","status":"starting"}\n',
    'CIMON_SBOM_ENABLED marker': 'Config: CIMON_SBOM_ENABLED=true',
    'binary garbage': '\x00\x01\x02\xff\xfe binary garbage',
    'diagnosis with builds and linker runs': diagnosisLines.join('\n') + '\n',
    'empty diagnosis hint (msg key)': JSON.stringify({ level: 'info', sbomsWritten: 1, hint: '', msg: 'SBOM diagnosis' }),
    'two diagnoses: the last wins': [
        JSON.stringify({ hint: 'first', message: 'SBOM diagnosis' }),
        JSON.stringify({ examples: ['a'], message: 'SBOM diagnosis: linker runs' }),
        JSON.stringify({ hint: 'second', message: 'SBOM diagnosis' }),
        JSON.stringify({ examples: ['b', 'c'], message: 'SBOM diagnosis: linker runs' }),
    ].join('\n'),
    'non-ASCII paths, split across chunks by byte': [
        sbomLine(3, { cyclonedx: '/home/jürgen/Документы/sbom.cdx.json', spdx: '/路径/sbom.spdx.json' }),
        '{"level":"debug","msg":"résumé ✓ 日本語"}',
    ].join('\n'),
    'a realistic job': [
        '{"level":"info","msg":"Cimon agent stopping"}',
        '{"level":"debug","msg":"env","vars":"CIMON_SBOM_ENABLED=1 CIMON_LOG_LEVEL=debug"}',
        ...Array.from({ length: 30 }, (_, i) => `{"level":"debug","msg":"exec","pid":${i}}`),
        sbomLine(1, { components: 1, relationships: 0, artifacts: 0 }),
        sbomLine(7),
        ...diagnosisLines,
        '{"level":"info","message":"Cimon terminated successfully"}',
    ].join('\n'),
};

describe('StopOutput: same parse results as the whole output', () => {
    for (const [name, output] of Object.entries(outputs)) {
        it(name, () => {
            for (const [how, chunks] of chunkings(output)) {
                const out = collect(chunks);
                assert.deepStrictEqual(parse(out.text), parse(accumulate(chunks)), how);
                assert.equal(out.droppedLines, 0, how);
                assert.equal(out.totalBytes, Buffer.byteLength(output), how);
            }
        });
    }

    it('splits lines across interleaved stdout and stderr chunks as the appended string did', () => {
        // exec calls one listener per stream; both append to one StopOutput
        // in the order the chunks arrive, as both appended to one string.
        const sequence = [
            ['stdout', '{"level":"info","msg":"SBOM fi'],
            ['stderr', 'les written","cyclonedx":"/x.cdx.json"}\n{"msg":"SBOM files written","spdx":"/'],
            ['stdout', 'y.spdx.json"}\nnoise\n'],
            ['stderr', diagnosisLines[2]],
        ];
        const out = new StopOutput();
        const listeners = { stdout: (d) => out.append(d), stderr: (d) => out.append(d) };
        for (const [stream, text] of sequence) listeners[stream](Buffer.from(text));
        out.end();
        const chunks = sequence.map(([, text]) => Buffer.from(text));
        assert.deepStrictEqual(parse(out.text), parse(accumulate(chunks)));
        assert.deepStrictEqual(
            parseSBOMEntries(out.text).map((e) => [e.cyclonedx, e.spdx]),
            [
                ['/x.cdx.json', ''],
                ['', '/y.spdx.json'],
            ]
        );
    });

    it('keeps exactly the lines with a marker, in order', () => {
        const out = collect([Buffer.from(outputs['a realistic job'])]);
        const expected = outputs['a realistic job']
            .split('\n')
            .filter((line) => SBOM_MARKERS.some((m) => line.includes(m)));
        assert.deepStrictEqual(out.text.split('\n'), expected);
    });
});

describe('StopOutput: output larger than fits in a string', () => {
    // About 1 MiB of debug lines the parsers skip.
    const fillerLine = '{"level":"debug","time":"2026-12-01T00:00:00Z","msg":"syscall observed","pid":4242,"comm":"cc1plus"}\n';
    const filler = Buffer.from(fillerLine.repeat(Math.ceil((1024 * 1024) / fillerLine.length)));
    const chunkCount = Math.ceil((V8_MAX_STRING_LENGTH * 1.15) / filler.length);

    it('does not throw, and finds SBOM lines at the start and the diagnosis at the end', () => {
        const out = new StopOutput();
        out.append(Buffer.from(sbomLine(1) + '\n'));
        // A line split across the boundary between two chunks.
        out.append(Buffer.from('{"level":"debug","msg":"cut'));
        for (let i = 0; i < chunkCount; i++) out.append(filler);
        out.append(Buffer.from(sbomLine(2) + '\n' + diagnosisLines.join('\n')));
        out.end();

        assert.ok(out.totalBytes > V8_MAX_STRING_LENGTH, `${out.totalBytes} bytes`);
        assert.equal(out.droppedLines, 0);
        const entries = parseSBOMEntries(out.text);
        assert.deepStrictEqual(
            entries.map((e) => e.cyclonedx),
            ['/build/app1/sbom.cdx.json', '/build/app2/sbom.cdx.json']
        );
        const diagnosis = parseSBOMDiagnosis(out.text);
        assert.equal(diagnosis.hint, 'no build got an SBOM: cmake build in D:\\a\\build: linked nothing');
        assert.equal(diagnosis.builds.length, 1);
        assert.equal(diagnosis.linkerExamples.length, 1);
        assert.equal(isSBOMEnabled(out.text), true);
    });

    it('does not throw on one line longer than fits in a string', () => {
        const noNewline = Buffer.alloc(filler.length, 'x');
        const out = new StopOutput();
        out.append(Buffer.from('{"level":"info","msg":"SBOM generation"}\n'));
        for (let i = 0; i < chunkCount; i++) out.append(noNewline);
        out.append(Buffer.from('\n' + sbomLine(9)));
        out.end();

        assert.ok(out.totalBytes > V8_MAX_STRING_LENGTH);
        // The long line has no marker, so nothing the parsers read is lost.
        assert.equal(out.droppedLines, 0);
        assert.equal(parseSBOMEntries(out.text).length, 1);
        assert.equal(isSBOMEnabled(out.text), true);
    });
});

describe('StopOutput: memory limits', () => {
    it('uses limits far above the lines the agent prints', () => {
        assert.ok(MAX_LINE_CHARS >= 1024 * 1024);
        assert.ok(MAX_KEPT_CHARS > MAX_LINE_CHARS);
        assert.ok(MAX_KEPT_CHARS < V8_MAX_STRING_LENGTH / 4);
    });

    it('does not keep a long line, and drops it only if it has a marker', () => {
        const long = 'y'.repeat(300);
        const out = collect(
            [
                Buffer.from(long.slice(0, 120)),
                Buffer.from(long.slice(120) + '\n'),
                Buffer.from(sbomLine(1) + '\n'),
            ],
            { maxLineChars: 250 }
        );
        assert.equal(out.droppedLines, 0);
        assert.equal(parseSBOMEntries(out.text).length, 1);
    });

    it('drops a long line whose marker is split across chunks after the limit', () => {
        const line = 'z'.repeat(400) + '"SBOM files written"' + 'z'.repeat(80);
        // Split inside the marker, well past the 250-character limit.
        const cut = 410;
        const out = collect(
            [Buffer.from(line.slice(0, cut)), Buffer.from(line.slice(cut) + '\n'), Buffer.from(sbomLine(2))],
            { maxLineChars: 250 }
        );
        assert.equal(out.droppedLines, 1);
        assert.equal(out.droppedChars, line.length);
        // The next line is read normally.
        assert.deepStrictEqual(parseSBOMEntries(out.text).map((e) => e.components), [2]);
    });

    it('drops a long line with a marker before the limit, ended by end()', () => {
        const out = collect([Buffer.from('"SBOM generation"' + 'w'.repeat(100)), Buffer.from('w'.repeat(400))], {
            maxLineChars: 250,
        });
        assert.equal(out.droppedLines, 1);
        assert.equal(out.droppedChars, 17 + 500);
        assert.equal(out.text, '');
    });

    it('drops a long line whose marker arrives in one piece after the limit', () => {
        const out = collect([Buffer.from('w'.repeat(500) + '"SBOM generation"\n')], { maxLineChars: 250 });
        assert.equal(out.droppedLines, 1);
        assert.equal(out.droppedChars, 517);
    });

    it('drops the oldest kept lines past the limit, keeping the end of the output', () => {
        const lines = Array.from({ length: 5000 }, (_, i) => sbomLine(i));
        const output = lines.join('\n') + '\n' + diagnosisLines.join('\n');
        const out = collect([Buffer.from(output)], { maxKeptChars: 2000 });

        const kept = out.text.split('\n');
        assert.ok(out.text.length <= 2000);
        assert.ok(kept.length > 3);
        // The last lines, in order, and nothing else.
        assert.deepStrictEqual(kept, [...lines, ...diagnosisLines].slice(-kept.length));
        assert.equal(out.droppedLines, lines.length + diagnosisLines.length - kept.length);
        const droppedChars = [...lines, ...diagnosisLines]
            .slice(0, -kept.length)
            .reduce((sum, l) => sum + l.length, 0);
        assert.equal(out.droppedChars, droppedChars);
        assert.equal(parseSBOMDiagnosis(out.text).hint, 'no build got an SBOM: cmake build in D:\\a\\build: linked nothing');
        assert.equal(parseSBOMEntries(out.text).at(-1).components, 4999);
    });
});

describe('StopOutput: log file', () => {
    function tempRoot() {
        return fs.mkdtempSync(path.join(os.tmpdir(), 'stop-output-test-'));
    }

    it('holds every byte, in order, including invalid UTF-8 and characters split across chunks', () => {
        const root = tempRoot();
        try {
            const euro = Buffer.from('€'); // three bytes
            const chunks = [
                Buffer.from('first line\n{"msg":"SBOM generation"} '),
                euro.subarray(0, 1),
                Buffer.concat([euro.subarray(1), Buffer.from('\r\n')]),
                Buffer.from([0xff, 0xfe, 0x00, 0x0a]),
                Buffer.from('last line, no newline'),
            ];
            const out = collect(chunks, { logRoot: root });
            assert.equal(out.logError, null);
            assert.ok(out.logFile.startsWith(path.join(root, 'cimon-agent-log-')));
            assert.equal(path.basename(out.logFile), 'cimon-agent.log');
            assert.deepStrictEqual(fs.readFileSync(out.logFile), Buffer.concat(chunks));
            assert.equal(out.totalBytes, Buffer.concat(chunks).length);
            assert.equal(isSBOMEnabled(out.text), true);

            out.discard();
            assert.equal(fs.existsSync(out.logDir), false);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('matches the output of a few MiB written in pipe-sized chunks', () => {
        const root = tempRoot();
        try {
            const output = Buffer.from(outputs['a realistic job'].repeat(2000));
            const chunks = [];
            for (let i = 0; i < output.length; i += 65536) chunks.push(output.subarray(i, i + 65536));
            const out = collect(chunks, { logRoot: root });
            assert.ok(fs.readFileSync(out.logFile).equals(output));
            assert.deepStrictEqual(parse(out.text), parse(accumulate(chunks)));
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('still parses when the log file cannot be created', () => {
        const out = collect([Buffer.from(sbomLine(1))], { logRoot: path.join(os.tmpdir(), 'no-such-dir-' + process.pid, 'x') });
        assert.ok(out.logError);
        assert.equal(out.logFile, null);
        assert.equal(parseSBOMEntries(out.text).length, 1);
        out.discard();
    });

    it('still parses, and reports the error, when writing the log file fails', () => {
        const root = tempRoot();
        try {
            const out = new StopOutput({ logRoot: root });
            out.append(Buffer.from('first\n'));
            // Make the next write fail.
            fs.closeSync(out._fd);
            out.append(Buffer.from(sbomLine(1)));
            out.end();
            assert.ok(out.logError);
            assert.equal(parseSBOMEntries(out.text).length, 1);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('StopOutput: never throws', () => {
    it('reports a chunk it could not read as a dropped line', () => {
        const out = new StopOutput();
        out.append(Buffer.from('{"msg":"SBOM files'));
        assert.doesNotThrow(() =>
            out.append({
                toString() {
                    throw new Error('unreadable');
                },
            })
        );
        out.append(Buffer.from(' written","cyclonedx":"/a"}\n' + sbomLine(4)));
        out.end();
        assert.equal(out.droppedLines, 1);
        // The line in progress is given up; the next line is read normally.
        assert.deepStrictEqual(parseSBOMEntries(out.text).map((e) => e.components), [4]);
    });

    it('can be ended and discarded more than once', () => {
        const out = new StopOutput();
        out.append(Buffer.from(sbomLine(1)));
        out.end();
        out.end();
        out.discard();
        out.discard();
        assert.equal(parseSBOMEntries(out.text).length, 1);
    });
});

describe('SBOM_MARKERS', () => {
    it('lists every string the parsers look for', () => {
        const source = fs.readFileSync(
            path.join(path.dirname(fileURLToPath(import.meta.url)), 'sbom-summary.js'),
            'utf8'
        );
        const searched = [...source.matchAll(/\.includes\((['"`])(.*?)\1\)/g)].map((m) => m[2]);
        assert.ok(searched.length >= 4, `found ${searched.length}`);
        for (const s of searched) assert.ok(SBOM_MARKERS.includes(s), `${s} is not in SBOM_MARKERS`);
    });

    it('has no marker with a newline', () => {
        for (const m of SBOM_MARKERS) assert.ok(!m.includes('\n') && !m.includes('\r'));
    });
});

describe('formatBytes', () => {
    it('formats bytes and MiB', () => {
        assert.equal(formatBytes(0), '0 bytes');
        assert.equal(formatBytes(1048575), '1048575 bytes');
        assert.equal(formatBytes(642 * 1024 * 1024 + 400 * 1024), '642.4 MiB');
    });
});
