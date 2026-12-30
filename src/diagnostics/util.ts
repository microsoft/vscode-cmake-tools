/**
 * Types and utilities for diagnostic parsing and handling
 */

import * as vscode from 'vscode';

/**
 * An association between a diagnostic and the path to a file. This is required
 * because `vscode.Diagnostic` does not have an associated file, just a location
 * within one.
 */
export interface FileDiagnostic {
    /**
     * The path to the file for which the diagnostic applies
     */
    filepath: string;

    /**
     * The actual diagnostic itself
     */
    diag: vscode.Diagnostic;
}

export enum FeedLineResult {
    Ok,
    NotMine,
}

export interface RawRelated {
    file: string;
    location: vscode.Range;
    message: string;
}

export interface RawDiagnostic {
    full: string;
    file: string;
    location: vscode.Range;
    severity: string;
    message: string;
    code?: string;
    related: RawRelated[];
}

/**
 * Get one less than the given number of number-string.
 *
 * If the number is greater than zero, returns that number minus one. If
 * the number is less than one, returns zero.
 * @param num A number or string representing a number
 */
export function oneLess(num: number | string): number {
    if (typeof num === 'string') {
        return oneLess(parseInt(num));
    } else {
        return Math.max(0, num - 1);
    }
}

/**
 * Convert a severity string from compiler output to a `vscode.DiagnosticSeverity`.
 * @param severity The severity string (e.g. 'warning', 'error', 'note')
 * @returns The corresponding `vscode.DiagnosticSeverity`, or `undefined` if unknown
 */
export function diagnosticSeverity(severity: string): vscode.DiagnosticSeverity | undefined {
    switch (severity) {
        case 'warning':
            return vscode.DiagnosticSeverity.Warning;
        case 'catastrophic error':
        case 'fatal error':
        case 'error':
            return vscode.DiagnosticSeverity.Error;
        case 'note':
        case 'info':
        case 'remark':
            return vscode.DiagnosticSeverity.Information;
    }
    return undefined;
}

// Multiple translation units can report the same warning in a shared header.
// Include related locations so different template instantiations stay distinct.
function diagnosticKey(diag: vscode.Diagnostic): string {
    return JSON.stringify([diag.range, diag.message, diag.severity, diag.source, diag.code, diag.tags, diag.relatedInformation]);
}

/**
 * Inserts a list of `FileDiagnostic` instances into a diagnostic collection.
 * @param coll The `vscode.DiagnosticCollecion` to populate.
 * @param fdiags The `FileDiagnostic` objects to insert into the collection
 *
 * @note The `coll` collection will be cleared of all previous contents
 */
export function populateCollection(coll: vscode.DiagnosticCollection, fdiags: Iterable<FileDiagnostic>) {
    // Clear the collection
    coll.clear();
    const byFile = new Map<string, Map<string, vscode.Diagnostic>>();
    for (const { filepath, diag } of fdiags) {
        let diagnostics = byFile.get(filepath);
        if (!diagnostics) {
            diagnostics = new Map();
            byFile.set(filepath, diagnostics);
        }
        diagnostics.set(diagnosticKey(diag), diag);
    }
    byFile.forEach((diagnostics, filepath) => {
        coll.set(vscode.Uri.file(filepath), Array.from(diagnostics.values()));
    });
}

/**
 * Adds a single `FileDiagnostic` to a diagnostic collection without clearing existing entries.
 * @param coll The `vscode.DiagnosticCollection` to add to.
 * @param fdiag The `FileDiagnostic` to add.
 */
export function addDiagnosticToCollection(coll: vscode.DiagnosticCollection, fdiag: FileDiagnostic) {
    const uri = vscode.Uri.file(fdiag.filepath);
    const existing = coll.get(uri);
    if (existing?.some(diag => diag.range.isEqual(fdiag.diag.range) && diagnosticKey(diag) === diagnosticKey(fdiag.diag))) {
        return;
    }
    const diags = existing ? [...existing, fdiag.diag] : [fdiag.diag];
    coll.set(uri, diags);
}

/**
 * Base class for parsing raw diagnostic information on a line-by-line basis
 */
export abstract class RawDiagnosticParser {
    /**
     * Get the diagnostics which have been parsed by this object
     */
    get diagnostics(): readonly RawDiagnostic[] {
        return this._diagnostics;
    }
    private readonly _diagnostics: RawDiagnostic[] = [];

    /**
     * Push another line into the parser
     * @param line Another line to parse
     */
    handleLine(line: string): boolean {
        const result = this.doHandleLine(line);
        if (result === FeedLineResult.Ok) {
            return true;
        } else if (result === FeedLineResult.NotMine) {
            return false;
        } else {
            this._diagnostics.push(result);
            return true;
        }
    }

    /**
     * Flush any diagnostic still buffered once the output stream has ended.
     *
     * Some parsers only emit a completed diagnostic when a *following* line
     * arrives (e.g. IAR waits for the line after the message). Without a flush
     * at end-of-output, the final diagnostic of a build would be silently
     * dropped. Returns `true` if a pending diagnostic was produced. Idempotent:
     * calling it again after it has flushed produces nothing.
     */
    finish(): boolean {
        const result = this.doFinish();
        if (result === FeedLineResult.Ok || result === FeedLineResult.NotMine) {
            return false;
        }
        this._diagnostics.push(result);
        return true;
    }

    /**
     * Implement in derived classes that buffer a pending diagnostic to emit it
     * when the output stream ends. Defaults to producing nothing.
     */
    protected doFinish(): RawDiagnostic | FeedLineResult {
        return FeedLineResult.NotMine;
    }

    /**
     * Implement in derived classes to parse a line. Returns a new diagnostic, or
     * `undefined` if the give line does not complete a diagnostic
     * @param line The line to process
     */
    protected abstract doHandleLine(line: string): RawDiagnostic | FeedLineResult;
}

/**
 * Match types for gcc related regex diagnostics
 */
export enum MatchType {
    Full,
    File,
    Line,
    Column,
    Severity,
    Message
}

/**
 * Regex pattern interface for generic gcc related regex diagnostics
 */
export interface RegexPattern {
    regexPattern: RegExp;
    matchTypes: MatchType[];
}
