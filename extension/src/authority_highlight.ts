/* --------------------------------------------------------------------------------------------
 * Highlights regions of authority code with a colored background:
 *  - The body of functions with an authority specifier (eg UFUNCTION(Server))
 *  - The block of statements that check for authority (eg if (HasAuthority()) { ... })
 *  - The single statement guarded by an authority check (eg if (HasAuthority()) DoThing();)
 *  - The code after an authority guard that early exits (eg if (!HasAuthority()) return;)
 * ------------------------------------------------------------------------------------------ */

'use strict';

import * as vscode from 'vscode';
import { FindAuthorityRegions, OffsetRegion } from './authority_scan';

const ConfigurationSection = 'UnrealAngelscript.authorityHighlight';

export function registerAuthorityHighlighting(context : vscode.ExtensionContext) : void
{
    context.subscriptions.push(new AuthorityHighlighter());
}

type CachedDocumentRegions = {
    version : number;
    regions : Array<OffsetRegion>;
};

class AuthorityHighlighter implements vscode.Disposable
{
    decorationType : vscode.TextEditorDecorationType;
    documentCache : Map<string, CachedDocumentRegions> = new Map<string, CachedDocumentRegions>();
    updateTimers : Map<string, any> = new Map<string, any>();
    eventDisposables : Array<vscode.Disposable> = [];

    constructor()
    {
        this.decorationType = this.CreateDecorationType();

        this.eventDisposables.push(
            vscode.window.onDidChangeActiveTextEditor(editor => {
                if (editor != null)
                    this.UpdateEditor(editor);
            }),
            vscode.window.onDidChangeVisibleTextEditors(editors => {
                editors.forEach(editor => this.UpdateEditor(editor));
            }),
            vscode.workspace.onDidChangeTextDocument(event => {
                this.QueueDocumentUpdate(event.document);
            }),
            vscode.workspace.onDidCloseTextDocument(document => {
                this.ForgetDocument(document);
            }),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration(ConfigurationSection))
                {
                    this.decorationType.dispose();
                    this.decorationType = this.CreateDecorationType();
                    this.documentCache.clear();
                    vscode.window.visibleTextEditors.forEach(editor => this.UpdateEditor(editor));
                }
            })
        );

        vscode.window.visibleTextEditors.forEach(editor => this.UpdateEditor(editor));
    }

    dispose() : void
    {
        this.updateTimers.forEach(timer => clearTimeout(timer));
        this.updateTimers.clear();
        this.documentCache.clear();
        this.decorationType.dispose();
        this.eventDisposables.forEach(disposable => disposable.dispose());
        this.eventDisposables = [];
    }

    CreateDecorationType() : vscode.TextEditorDecorationType
    {
        let color = this.GetSetting<string>('color', 'rgba(255, 235, 59, 0.3)');
        return vscode.window.createTextEditorDecorationType({
            backgroundColor: color,
            isWholeLine: true,
            // The overview ruler marks are what shows up on the minimap.
            overviewRulerColor: color,
            overviewRulerLane: vscode.OverviewRulerLane.Full,
        });
    }

    GetSetting<T>(name : string, defaultValue : T) : T
    {
        return vscode.workspace.getConfiguration('UnrealAngelscript').get<T>('authorityHighlight.' + name, defaultValue);
    }

    IsEnabled() : boolean
    {
        return this.GetSetting<boolean>('enable', true);
    }

    UpdateEditor(editor : vscode.TextEditor) : void
    {
        let ranges = this.GetRegions(editor.document).map(region => ConvertRegionToLineRange(editor.document, region));
        editor.setDecorations(this.decorationType, ranges);
    }

    GetRegions(document : vscode.TextDocument) : Array<OffsetRegion>
    {
        if (document.languageId != 'angelscript' || !this.IsEnabled())
            return [];

        let cacheKey = document.uri.toString();
        let cached = this.documentCache.get(cacheKey);
        if (cached != null && cached.version == document.version)
            return cached.regions;

        let regions = FindAuthorityRegions(document.getText(), {
            functionSpecifiers: this.GetSetting<Array<string>>('functionSpecifiers', ['Server', 'BlueprintAuthorityOnly']),
            conditionFunctions: this.GetSetting<Array<string>>('conditionFunctions', ['HasAuthority']),
        });

        this.documentCache.set(cacheKey, { version: document.version, regions: regions });
        return regions;
    }

    QueueDocumentUpdate(document : vscode.TextDocument) : void
    {
        if (document.languageId != 'angelscript')
            return;

        let cacheKey = document.uri.toString();
        let existingTimer = this.updateTimers.get(cacheKey);
        if (existingTimer != null)
            clearTimeout(existingTimer);

        this.updateTimers.set(cacheKey, setTimeout(() =>
        {
            this.updateTimers.delete(cacheKey);
            vscode.window.visibleTextEditors.forEach(editor =>
            {
                if (editor.document.uri.toString() == cacheKey)
                    this.UpdateEditor(editor);
            });
        }, 150));
    }

    ForgetDocument(document : vscode.TextDocument) : void
    {
        let cacheKey = document.uri.toString();
        this.documentCache.delete(cacheKey);

        let timer = this.updateTimers.get(cacheKey);
        if (timer != null)
        {
            clearTimeout(timer);
            this.updateTimers.delete(cacheKey);
        }
    }
}

// Converts an offset region to a whole-line vscode range, ie the lines from the first block
// content line up to and including the last block content line. The closing brace line is not
// part of the region, so it is never highlighted.
function ConvertRegionToLineRange(document : vscode.TextDocument, region : OffsetRegion) : vscode.Range
{
    let startPosition = document.positionAt(region.start);
    let endPosition = document.positionAt(region.end);
    return new vscode.Range(startPosition.line, 0, endPosition.line, document.lineAt(endPosition.line).range.end.character);
}
