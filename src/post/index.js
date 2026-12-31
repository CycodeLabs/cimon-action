import * as core from '@actions/core';
import * as exec from '@actions/exec';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DefaultArtifactClient } from '@actions/artifact';
import {
    parseSBOMEntries,
    parseSBOMDiagnosis,
    isSBOMEnabled,
    writeSBOMSummary,
} from './sbom-summary.js';
import { installDirToRemove } from './install-dir.js';
import { stopBinary } from './stop-binary.js';
import { StopOutput, formatBytes } from './stop-output.js';

function getActionConfig() {
    return {
        cimon: {
            logLevel: core.getInput('log-level'),
        },
    };
}

async function sudoExists() {
    try {
        const retval = await exec.exec('sudo', ['-v'], {
            silent: true,
        });
        return retval === 0;
    } catch (error) {
        return false;
    }
}

async function run(config) {
    const isWindows = process.platform === 'win32';

    // The main step refuses to start the agent on other runners (see
    // src/main/index.js), so there is nothing to stop here. Skip instead
    // of downloading anything.
    if (process.platform !== 'linux' && !isWindows) {
        core.info(
            `Cimon agent runs on Linux and Windows; nothing to stop on ${process.platform}`
        );
        return;
    }

    // Stop with the same binary the main step started, and never install
    // another release here: see stop-binary.js.
    const savedPath = core.getState('release-path');
    const binary = stopBinary(savedPath, fs.existsSync);
    if (binary.skip) {
        core.info(binary.skip);
        removeInstallDir('');
        return;
    }
    const cimonPath = binary.path;
    core.info(`Stopping Cimon with ${cimonPath}`);

    const env = {
        ...process.env,
        CIMON_LOG_LEVEL: config.cimon.logLevel,
    };

    // Capture stdout/stderr to parse SBOM entries from the stop output.
    // exec still echoes all of it to the job log (silent: false). StopOutput
    // streams it to a file for the agent-log artifact and keeps in memory
    // only the lines the SBOM parsers read: at debug level the agent can
    // print more than fits in one string (see stop-output.js).
    const stopOutput = new StopOutput({
        logRoot: process.env.RUNNER_TEMP || os.tmpdir(),
    });
    const options = {
        env,
        silent: false,
        listeners: {
            stdout: (data) => {
                stopOutput.append(data);
            },
            stderr: (data) => {
                stopOutput.append(data);
            },
        },
        ignoreReturnCode: true,
    };

    var retval;
    const sudo = !isWindows && (await sudoExists());

    try {
        if (sudo) {
            retval = await exec.exec(
                'sudo',
                ['-E', cimonPath, 'agent', 'stop'],
                options
            );
        } else {
            retval = await exec.exec(cimonPath, ['agent', 'stop'], options);
        }
    } catch (error) {
        stopOutput.discard();
        throw error;
    }
    stopOutput.end();

    if (stopOutput.droppedLines > 0) {
        core.warning(
            `Cimon: \`cimon agent stop\` printed ${formatBytes(stopOutput.totalBytes)}. ` +
                `${stopOutput.droppedLines} of its SBOM lines (${stopOutput.droppedChars} characters) ` +
                'did not fit in memory and were left out, so the SBOM summary, ' +
                'diagnosis and SBOM artifact may be incomplete. ' +
                (stopOutput.logError
                    ? 'The full output is in the job log above.'
                    : `The full output is in the ${agentLogArtifactName()} artifact.`)
        );
    }

    // Parse SBOM entries from the stop output (always, for upload and summary).
    const sbomOutput = stopOutput.text;
    const sbomEntries = parseSBOMEntries(sbomOutput);
    // The Windows agent explains a job without SBOMs, and linker runs it
    // could not follow, in its diagnosis.
    const diagnosis = parseSBOMDiagnosis(sbomOutput);
    const sbomEnabled =
        isSBOMEnabled(sbomOutput) ||
        (diagnosis !== null && !diagnosis.hint.startsWith('SBOM generation is off'));
    if (diagnosis && diagnosis.hint) {
        core.warning(`Cimon SBOM: ${diagnosis.hint}`);
    }

    // Display SBOM summary in job summary.
    const reportJobSummary = core.getBooleanInput('report-job-summary');
    if (reportJobSummary) {
        await writeSBOMSummary(core, sbomEntries, { sbomEnabled, diagnosis });
    }

    // Upload SBOM files as artifacts (best-effort, never fails the workflow).
    await uploadSBOMArtifacts(sbomEntries, core.getInput('sbom-artifact-name') || 'cimon-sbom');

    // Keep the agent's output as an artifact when the Windows agent explains
    // a problem, or at debug level, so that one file carries what a report
    // of the problem needs; and when SBOM lines were left out above, which
    // the warning says the artifact holds.
    if (
        (diagnosis && diagnosis.hint) ||
        config.cimon.logLevel == 'debug' ||
        config.cimon.logLevel == 'trace' ||
        stopOutput.droppedLines > 0
    ) {
        await uploadAgentLog(stopOutput);
    } else {
        stopOutput.discard();
    }

    if (retval !== 0) {
        throw new Error(`Failed stopping Cimon process: ${retval}`);
    }
    // Only once the agent has stopped: it runs from there.
    removeInstallDir(cimonPath);
}

// removeInstallDir removes the directory that the main step downloaded cimon
// into, if it did (see install-dir.js). It never fails the job.
function removeInstallDir(binaryPath) {
    const dir = installDirToRemove(core.getState('install-dir'), binaryPath);
    if (!dir) {
        return;
    }
    try {
        // On Windows a program that has just ended can still hold its file.
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        core.info(`Removed ${dir}`);
    } catch (error) {
        core.warning(`Cimon: could not remove ${dir}: ${error.message}`);
    }
}

/**
 * Uploads SBOM files as GitHub Actions artifacts after cimon stop.
 * This runs in the post step — after cimon has flushed all SBOMs to disk —
 * so files are guaranteed to exist (unlike user upload steps that may race
 * with async SBOM generation).
 *
 * Best-effort: errors are logged as warnings, never fail the workflow.
 */
async function uploadSBOMArtifacts(sbomEntries, artifactName) {
    if (!sbomEntries || sbomEntries.length === 0) return;

    // Collect all existing SBOM files from parsed entries.
    const filesToUpload = [];
    for (const entry of sbomEntries) {
        // Skip entries with trivial content (TryCompile noise, etc.)
        if (entry.hasStats && entry.components <= 1 && entry.relationships === 0 && entry.artifacts === 0) {
            continue;
        }
        for (const filePath of [entry.cyclonedx, entry.spdx]) {
            if (filePath && fs.existsSync(filePath)) {
                filesToUpload.push(filePath);
                // The agent's signature beside it (CIMON_SBOM_SIGN_ENABLED).
                if (fs.existsSync(filePath + '.sig')) {
                    filesToUpload.push(filePath + '.sig');
                }
            }
        }
    }

    if (filesToUpload.length === 0) {
        core.info('SBOM: no files to upload as artifacts');
        return;
    }

    // Also include evidence files if they sit alongside the SBOMs.
    for (const sbomFile of [...filesToUpload]) {
        const dir = path.dirname(sbomFile);
        const evidencePath = path.join(dir, 'sbom.evidence.json');
        if (fs.existsSync(evidencePath) && !filesToUpload.includes(evidencePath)) {
            filesToUpload.push(evidencePath);
        }
    }

    // Determine the root directory for artifact paths.
    // When CIMON_SBOM_OUTPUT_DIRECTORY is set, use it directly so that
    // the artifact ZIP contains clean relative paths like
    // "build-myapp/sbom.cdx.json" instead of full host paths.
    let rootDir;
    const sbomOutputDir = process.env.CIMON_SBOM_OUTPUT_DIRECTORY;
    if (sbomOutputDir) {
        const normalizedOutputDir = path.resolve(sbomOutputDir);
        const allUnderOutputDir = filesToUpload.every(
            (f) => f.startsWith(normalizedOutputDir + path.sep) || f === normalizedOutputDir
        );
        rootDir = allUnderOutputDir ? normalizedOutputDir : findCommonRoot(filesToUpload);
    } else {
        rootDir = findCommonRoot(filesToUpload);
    }

    try {
        const artifact = new DefaultArtifactClient();
        const { id, size } = await artifact.uploadArtifact(
            artifactName,
            filesToUpload,
            rootDir,
            { retentionDays: 90 }
        );
        core.info(`SBOM: uploaded ${filesToUpload.length} files as artifact (id=${id}, size=${size})`);
    } catch (err) {
        // Best-effort — never fail the workflow because of upload issues.
        core.warning(`SBOM: artifact upload failed (non-fatal): ${err.message}`);
    }
}

// One per job: a workflow run's artifacts need distinct names.
function agentLogArtifactName() {
    return process.env.GITHUB_JOB ? `cimon-agent-log-${process.env.GITHUB_JOB}` : 'cimon-agent-log';
}

/**
 * Uploads the output of `cimon agent stop`, which carries the agent's log,
 * as the cimon-agent-log-<job> artifact. StopOutput has already written it
 * to its log file. Best-effort.
 */
async function uploadAgentLog(stopOutput) {
    if (stopOutput.totalBytes === 0) {
        stopOutput.discard();
        return;
    }
    try {
        // The file is incomplete, or missing, if creating or writing it failed.
        if (stopOutput.logError) throw stopOutput.logError;
        const artifact = new DefaultArtifactClient();
        const name = agentLogArtifactName();
        const { id } = await artifact.uploadArtifact(name, [stopOutput.logFile], stopOutput.logDir, {
            retentionDays: 30,
        });
        core.info(`Cimon: uploaded the agent's log as the ${name} artifact (id=${id})`);
    } catch (err) {
        core.warning(`Cimon: uploading the agent's log failed (non-fatal): ${err.message}`);
    }
}

/**
 * Find the longest common directory prefix for a list of absolute paths.
 */
function findCommonRoot(paths) {
    if (paths.length === 0) return '/';
    if (paths.length === 1) return path.dirname(paths[0]);

    const dirs = paths.map((p) => path.dirname(p));
    const segments = dirs[0].split(path.sep);
    let common = '';
    for (let i = 0; i < segments.length; i++) {
        const candidate = segments.slice(0, i + 1).join(path.sep) || path.sep;
        if (dirs.every((d) => d.startsWith(candidate + path.sep) || d === candidate)) {
            common = candidate;
        } else {
            break;
        }
    }
    return common || path.sep;
}

try {
    await run(getActionConfig());
} catch (error) {
    const failOnError = core.getBooleanInput('fail-on-error');
    const reportJobSummary = core.getBooleanInput('report-job-summary');
    const log = error.message;
    if (failOnError) {
        core.setFailed(log);
    } else if (reportJobSummary) {
        await core.summary
            .addHeading('Cimon Security Report - Failure')
            .addRaw(
                'Cimon encountered an error and was shut down due to the "fail-on-error=false" flag. Details of the error are below:'
            )
            .addCodeBlock(log)
            .write();
    }
}
