// StopOutput collects the output of `cimon agent stop` without holding all
// of it in memory.
//
// At debug level the agent can print more than fits in one JavaScript
// string (about 512 MiB), and appending every chunk to a string then throws
// "RangeError: Invalid string length" and crashes the post step. Instead:
//   - every chunk is written, byte for byte, to a file under the given
//     directory (RUNNER_TEMP), which becomes the agent-log artifact;
//   - only the lines the SBOM parsers read (lines with one of SBOM_MARKERS)
//     are kept in memory, and `text` joins them with newlines. The parsers
//     skip every other line, and no marker contains a newline, so they
//     return the same from `text` as from the whole output.
//
// stdout and stderr chunks go through one line buffer, in the order they
// arrive, so lines are split exactly as they were when both streams were
// appended to one string.
//
// Memory stays bounded however much the agent prints:
//   - a line longer than maxLineChars is not kept; it counts as dropped
//     only if it contains a marker;
//   - when the kept lines exceed maxKeptChars, the oldest are dropped, so
//     the diagnosis and SBOM lines the agent prints at the end are kept.
// The default limits are far above what the agent prints in those lines,
// so for real output nothing is dropped.
//
// append() never throws: exec calls it from a stream 'data' handler, where
// an exception crashes the step and skips echoing that chunk to the log.

import fs from 'fs';
import path from 'path';
import { SBOM_MARKERS } from './sbom-summary.js';

export const MAX_LINE_CHARS = 8 * 1024 * 1024;
export const MAX_KEPT_CHARS = 64 * 1024 * 1024;

// The end of a long line that could hold the start of a marker that
// continues in the next piece.
const MARKER_TAIL_CHARS = Math.max(...SBOM_MARKERS.map((m) => m.length)) - 1;

function hasMarker(text) {
    return SBOM_MARKERS.some((m) => text.includes(m));
}

export class StopOutput {
    /**
     * @param {{logRoot?: string|null, maxLineChars?: number, maxKeptChars?: number}} options
     *   logRoot: directory to create the log file in (null: keep no file).
     */
    constructor({
        logRoot = null,
        maxLineChars = MAX_LINE_CHARS,
        maxKeptChars = MAX_KEPT_CHARS,
    } = {}) {
        this.totalBytes = 0;
        // Lines with a marker that were not kept, and their length.
        this.droppedLines = 0;
        this.droppedChars = 0;
        this.logDir = null;
        this.logFile = null;
        // Set when the log file could not be created or written: it is
        // then incomplete and must not be uploaded.
        this.logError = null;

        this._maxLineChars = maxLineChars;
        this._maxKeptChars = maxKeptChars;
        this._fd = null;
        this._kept = [];
        this._keptHead = 0;
        this._keptChars = 0;
        this._ended = false;
        this._resetLine();

        if (logRoot) {
            try {
                this.logDir = fs.mkdtempSync(path.join(logRoot, 'cimon-agent-log-'));
                this.logFile = path.join(this.logDir, 'cimon-agent.log');
                this._fd = fs.openSync(this.logFile, 'w');
            } catch (err) {
                this.logError = err;
                this._closeLog();
            }
        }
    }

    /** Adds a chunk of stdout or stderr (a Buffer, as exec passes it). */
    append(data) {
        try {
            // Log the bytes first, so the file is complete even if decoding fails.
            const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
            this.totalBytes += bytes.length;
            this._writeLog(bytes);
            // Decode each chunk on its own, as the post step always has.
            this._addText(Buffer.isBuffer(data) ? data.toString() : String(data));
        } catch {
            // Not expected. Give up on the line in progress as if it were
            // too long and had a marker, so that it is reported as dropped
            // (its length is then a lower bound).
            if (!this._overflow) this._overflowChars = this._pending.length;
            this._pending = '';
            this._tail = '';
            this._overflow = true;
            this._overflowMarker = true;
        }
    }

    /** Ends the output: keeps a last line without a newline, closes the log. */
    end() {
        if (this._ended) return;
        this._ended = true;
        try {
            this._endLine();
        } catch {
            this.droppedLines++;
        }
        this._closeLog();
    }

    /** Removes the log file, for when it is not uploaded. */
    discard() {
        this._closeLog();
        if (this.logDir) {
            try {
                fs.rmSync(this.logDir, { recursive: true, force: true });
            } catch {
                // Best effort: it is under RUNNER_TEMP, which the runner cleans.
            }
        }
    }

    /** The kept lines, joined with newlines: the input for the SBOM parsers. */
    get text() {
        return this._kept.slice(this._keptHead).join('\n');
    }

    _writeLog(bytes) {
        if (this._fd === null) return;
        try {
            let offset = 0;
            while (offset < bytes.length) {
                const written = fs.writeSync(this._fd, bytes, offset, bytes.length - offset);
                if (written <= 0) throw new Error(`writing ${this.logFile} made no progress`);
                offset += written;
            }
        } catch (err) {
            this.logError = err;
            this._closeLog();
        }
    }

    _closeLog() {
        if (this._fd === null) return;
        const fd = this._fd;
        this._fd = null;
        try {
            fs.closeSync(fd);
        } catch (err) {
            this.logError = this.logError || err;
        }
    }

    _addText(text) {
        let start = 0;
        for (;;) {
            const newline = text.indexOf('\n', start);
            if (newline === -1) {
                this._extendLine(start === 0 ? text : text.slice(start));
                return;
            }
            this._extendLine(text.slice(start, newline));
            this._endLine();
            start = newline + 1;
        }
    }

    _extendLine(piece) {
        if (piece.length === 0) return;
        if (!this._overflow) {
            if (this._pending.length + piece.length <= this._maxLineChars) {
                this._pending += piece;
                return;
            }
            // Too long to keep: from here on only note whether the line
            // has a marker, and how long it is.
            this._overflow = true;
            this._overflowMarker = hasMarker(this._pending);
            this._overflowChars = this._pending.length;
            this._tail = this._pending.slice(-MARKER_TAIL_CHARS);
            this._pending = '';
        }
        this._overflowChars += piece.length;
        if (!this._overflowMarker) {
            const window = this._tail + piece;
            this._overflowMarker = hasMarker(window);
            this._tail = window.slice(-MARKER_TAIL_CHARS);
        }
    }

    _endLine() {
        if (this._overflow) {
            if (this._overflowMarker) {
                this.droppedLines++;
                this.droppedChars += this._overflowChars;
            }
        } else if (hasMarker(this._pending)) {
            this._keep(this._pending);
        }
        this._resetLine();
    }

    _resetLine() {
        this._pending = '';
        this._overflow = false;
        this._overflowMarker = false;
        this._overflowChars = 0;
        this._tail = '';
    }

    _keep(line) {
        this._kept.push(line);
        // Each kept line costs its length plus the newline that joins it.
        this._keptChars += line.length + 1;
        while (this._keptChars > this._maxKeptChars && this._keptHead < this._kept.length) {
            const oldest = this._kept[this._keptHead];
            this._kept[this._keptHead] = undefined;
            this._keptHead++;
            this._keptChars -= oldest.length + 1;
            this.droppedLines++;
            this.droppedChars += oldest.length;
        }
        if (this._keptHead > 1024 && this._keptHead * 2 > this._kept.length) {
            this._kept = this._kept.slice(this._keptHead);
            this._keptHead = 0;
        }
    }
}

/** Formats a byte count for the job log, e.g. "612.4 MiB". */
export function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return `${bytes} bytes`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
