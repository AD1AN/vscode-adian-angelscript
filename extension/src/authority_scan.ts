/* --------------------------------------------------------------------------------------------
 * Authority code region scanner.
 *
 * Finds the offsets of regions of Angelscript code that execute with authority, ie:
 *  - The body of functions with an authority specifier (eg UFUNCTION(Server))
 *  - The block of statements that check for authority (eg if (HasAuthority()) { ... })
 *  - The single statement guarded by an authority check (eg if (HasAuthority()) DoThing();)
 *  - The code after an authority guard that early exits (eg if (!HasAuthority()) return;)
 *
 * This module is pure text scanning without any vscode imports, so it can be tested standalone.
 * ------------------------------------------------------------------------------------------ */

'use strict';

export type OffsetRegion = {
    start : number;
    end : number;
};

export type AuthorityScanOptions = {
    functionSpecifiers : Array<string>;
    conditionFunctions : Array<string>;
};

// Replaces the contents of comments and string literals with spaces so that braces and keywords
// inside of them can never be matched by the region scanner. The returned string has the exact
// same length as the input, so offsets in the masked text are valid in the original text too.
export function MaskCommentsAndStrings(text : string) : string
{
    let chars = text.split('');
    let length = text.length;
    let index = 0;

    while (index < length)
    {
        let char = text[index];
        let next = index + 1 < length ? text[index + 1] : '';

        if (char == '/' && next == '/')
        {
            chars[index] = ' ';
            chars[index + 1] = ' ';
            index += 2;
            while (index < length && text[index] != '\n')
            {
                chars[index] = ' ';
                ++index;
            }
            // Keep the newline itself, it does not need to be masked.
        }
        else if (char == '/' && next == '*')
        {
            let end = text.indexOf('*/', index + 2);
            let stop = end == -1 ? length : end + 2;
            for (let maskedIndex = index; maskedIndex < stop; ++maskedIndex)
            {
                if (text[maskedIndex] != '\n')
                    chars[maskedIndex] = ' ';
            }
            index = stop;
        }
        else if (char == '"' || char == '\'')
        {
            index = MaskStringLiteral(text, chars, index, char);
        }
        else
        {
            ++index;
        }
    }

    return chars.join('');
}

// Masks a string literal starting at the given index, returns the index right after the literal.
// Handles 'strings', "strings", r"raw strings" and """triple quoted strings""".
function MaskStringLiteral(text : string, chars : Array<string>, startIndex : number, quote : string) : number
{
    let length = text.length;

    // Triple quoted strings can span lines and don't process escape sequences.
    if (quote == '"' && text[startIndex + 1] == '"' && text[startIndex + 2] == '"')
    {
        let end = text.indexOf('"""', startIndex + 3);
        let stop = end == -1 ? length : end + 3;
        for (let index = startIndex; index < stop; ++index)
        {
            if (text[index] != '\n')
                chars[index] = ' ';
        }
        return stop;
    }

    // Raw strings (r"...") don't process escape sequences.
    let isRawString = false;
    if (startIndex > 0 && (text[startIndex - 1] == 'r' || text[startIndex - 1] == 'R') &&
        (startIndex < 2 || !/[A-Za-z0-9_$]/.test(text[startIndex - 2])))
    {
        isRawString = true;
    }

    chars[startIndex] = ' ';
    let index = startIndex + 1;
    while (index < length)
    {
        let char = text[index];
        if (char == quote)
        {
            chars[index] = ' ';
            return index + 1;
        }

        if (char == '\\')
        {
            if (isRawString)
            {
                chars[index] = ' ';
                ++index;
                continue;
            }

            chars[index] = ' ';
            ++index;
            if (index < length)
            {
                chars[index] = ' ';
                ++index;
            }
            continue;
        }

        if (char == '\n')
        {
            // Unterminated string literal, let the newline survive and stop masking.
            if (!isRawString)
                return index;
        }

        chars[index] = ' ';
        ++index;
    }

    return index;
}

// Finds the offsets of regions of authority code, sorted by start offset and with any
// overlapping regions merged together.
export function FindAuthorityRegions(text : string, options : AuthorityScanOptions) : Array<OffsetRegion>
{
    let regions : Array<OffsetRegion> = [];

    if (options.functionSpecifiers.length > 0 || options.conditionFunctions.length > 0)
    {
        let masked = MaskCommentsAndStrings(text);

        // Find the bodies of functions marked with an authority specifier (eg UFUNCTION(Server)).
        if (options.functionSpecifiers.length > 0)
        {
            let specifierRegex = BuildWordMatchRegex(options.functionSpecifiers);
            let macroRegex = /\bufunction\s*\(/gi;

            let macroMatch : RegExpExecArray | null;
            while ((macroMatch = macroRegex.exec(masked)) != null)
            {
                let openParen = macroRegex.lastIndex - 1;
                let closeParen = FindMatchingParen(masked, openParen);
                if (closeParen == -1)
                    continue;

                if (!specifierRegex.test(masked.slice(openParen + 1, closeParen)))
                    continue;

                let region = FindBlockAfterFunctionSignature(masked, closeParen + 1);
                if (region != null)
                    regions.push(region);
            }
        }

        // Find the statements and blocks that check for authority (eg if (HasAuthority()) { ... }
        // and if (HasAuthority()) DoThing();).
        if (options.conditionFunctions.length > 0)
        {
            let callRegex = BuildFunctionCallRegex(options.conditionFunctions);

            let callMatch : RegExpExecArray | null;
            while ((callMatch = callRegex.exec(masked)) != null)
            {
                let openParen = callRegex.lastIndex - 1;
                let closeParen = FindMatchingParen(masked, openParen);
                if (closeParen == -1)
                    continue;

                // Only calls that are part of a condition guard authority code (eg
                // if (HasAuthority())), a call in a plain expression (eg bool b = HasAuthority();)
                // does not.
                let conditionOpen = FindConditionOpen(masked, callMatch.index);
                if (conditionOpen == -1)
                    continue;

                let conditionClose = FindMatchingParen(masked, conditionOpen);
                if (conditionClose == -1)
                    continue;

                // A negated check that early exits (eg if (!HasAuthority()) return;) makes all the
                // code after it in the block run with authority.
                let region : OffsetRegion | null = null;
                if (IsNegatedCondition(masked, conditionOpen, conditionClose, openParen, closeParen))
                    region = FindGuardRegion(masked, conditionClose);

                if (region == null)
                    region = FindBlockOrStatementAfterCondition(masked, conditionClose + 1);

                if (region != null)
                    regions.push(region);
            }
        }
    }

    return MergeRegions(regions);
}

// Builds a case-insensitive regex that matches any of the words surrounded by word boundaries.
function BuildWordMatchRegex(words : Array<string>) : RegExp
{
    return new RegExp('\\b(?:' + words.map(EscapeRegex).join('|') + ')\\b', 'i');
}

// Builds a case-insensitive regex that matches a call of any of the function names, with the
// regex lastIndex ending on the opening parenthesis of the call.
function BuildFunctionCallRegex(functionNames : Array<string>) : RegExp
{
    return new RegExp('\\b(?:' + functionNames.map(EscapeRegex).join('|') + ')\\s*\\(', 'gi');
}

function EscapeRegex(word : string) : string
{
    return word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Finds the matching closing parenthesis for the parenthesis at the given index, returns -1 if
// there is none.
export function FindMatchingParen(masked : string, openParenIndex : number) : number
{
    let depth = 0;
    for (let index = openParenIndex; index < masked.length; ++index)
    {
        let char = masked[index];
        if (char == '(')
        {
            ++depth;
        }
        else if (char == ')')
        {
            --depth;
            if (depth == 0)
                return index;
        }
    }

    return -1;
}

// Finds the matching closing brace for the brace at the given index, returns -1 if there is none.
export function FindMatchingBrace(masked : string, openBraceIndex : number) : number
{
    let depth = 0;
    for (let index = openBraceIndex; index < masked.length; ++index)
    {
        let char = masked[index];
        if (char == '{')
        {
            ++depth;
        }
        else if (char == '}')
        {
            --depth;
            if (depth == 0)
                return index;
        }
    }

    return -1;
}

// Finds the body block of a function whose signature starts right after the specifier list,
// skipping over function declarations without a body (eg UFUNCTION(Server) void Foo();).
function FindBlockAfterFunctionSignature(masked : string, searchStart : number) : OffsetRegion | null
{
    for (let index = searchStart; index < masked.length; ++index)
    {
        let char = masked[index];
        if (char == ';')
            return null; // Function declaration without a body.

        if (char == '}')
            return null; // Didn't find a function signature before the scope ended.

        if (char != '{')
            continue;

        // Make sure the skipped over text looks like a function signature.
        let signature = masked.slice(searchStart, index);
        if (signature.indexOf('(') == -1 || signature.indexOf(')') == -1)
            return null;

        let closeBrace = FindMatchingBrace(masked, index);
        if (closeBrace == -1)
            return null;

        return FindBlockRegion(masked, index, closeBrace);
    }

    return null;
}

// Finds the open parenthesis of the condition that an authority check call is part of (eg for
// if (A && HasAuthority()) it is the parenthesis right after the if). Returns -1 when the call is
// not part of a condition (eg bool b = HasAuthority();) since no code is guarded by the call then.
// Walks outward over enclosing parentheses (eg over the Foo of if (Foo(HasAuthority()))) and stops
// at statement boundaries.
function FindConditionOpen(masked : string, callStart : number) : number
{
    let depth = 0;

    for (let index = callStart - 1; index >= 0; --index)
    {
        let char = masked[index];

        if (char == ';' || char == '{' || char == '}')
            return -1; // Statement boundary reached without finding a condition.

        if (char == ')')
        {
            ++depth;
            continue;
        }

        if (char != '(')
            continue;

        if (depth > 0)
        {
            --depth;
            continue;
        }

        // Enclosing parenthesis found, it belongs to a condition only when the token before it is
        // a condition keyword (eg if), otherwise it belongs to a call or extra parentheses (eg the
        // Foo of Foo(HasAuthority())) and the search continues further outward.
        let tokenEnd = SkipBlanksBackward(masked, index - 1);
        let tokenStart = tokenEnd;
        while (tokenStart >= 0 && /[A-Za-z0-9_$]/.test(masked[tokenStart]))
            --tokenStart;

        if (IsConditionKeyword(masked.slice(tokenStart + 1, tokenEnd + 1)))
            return index;
    }

    return -1;
}

// Finds the code that runs under an authority condition, ie either a block of statements (eg
// if (HasAuthority()) { ... }) or a single statement without a block (eg
// if (HasAuthority()) Chunk.SpawnFoliage();). Returns null when there is no code to highlight.
function FindBlockOrStatementAfterCondition(masked : string, searchStart : number) : OffsetRegion | null
{
    let start = SkipBlanks(masked, searchStart);
    if (start >= masked.length)
        return null;

    let char = masked[start];

    if (char == ';')
        return null; // Empty statement (eg if (HasAuthority());).

    if (char == '}')
        return null; // Didn't find any code before the scope ended.

    if (char == '{')
    {
        let closeBrace = FindMatchingBrace(masked, start);
        if (closeBrace == -1)
            return null;

        return FindBlockRegion(masked, start, closeBrace);
    }

    return FindStatementRegion(masked, start);
}

// Finds the region of a single statement without a block, from the first character of the
// statement through the semicolon that terminates it. Statements inside parentheses (eg the
// counter of a for statement) never terminate the statement.
function FindStatementRegion(masked : string, start : number) : OffsetRegion | null
{
    let depth = 0;

    for (let index = start; index < masked.length; ++index)
    {
        let char = masked[index];

        if (char == '(')
        {
            ++depth;
        }
        else if (char == ')')
        {
            if (depth == 0)
                return null; // Statement without a terminating semicolon.

            --depth;
        }
        else if (depth == 0 && (char == ';' || char == '{' || char == '}'))
        {
            if (char != ';')
                return null; // Statement without a terminating semicolon.

            return { start: start, end: index };
        }
    }

    return null;
}

// Finds the region of code guarded by a negated authority check that early exits, ie everything
// from the exit statement (eg the return of if (!HasAuthority()) return;) through the end of the
// enclosing block, since all of that code only runs with authority. Returns null when the
// statement after the condition does not early exit or there is no enclosing block.
function FindGuardRegion(masked : string, conditionClose : number) : OffsetRegion | null
{
    let statementStart = SkipBlanks(masked, conditionClose + 1);
    let statementEnd = statementStart;
    while (statementEnd < masked.length && /[A-Za-z0-9_$]/.test(masked[statementEnd]))
        ++statementEnd;

    if (!IsEarlyExitKeyword(masked.slice(statementStart, statementEnd)))
        return null;

    let blockOpen = FindEnclosingBlockOpen(masked, statementStart - 1);
    if (blockOpen == -1)
        return null;

    let blockClose = FindMatchingBrace(masked, blockOpen);
    if (blockClose == -1)
        return null;

    let end = TrimTrailingBlanks(masked, blockClose - 1);
    if (end < statementStart)
        return null; // Block without any content after the exit statement.

    return { start: statementStart, end: end };
}

// Checks whether a condition is exactly a negation of the authority check call, ie it contains
// nothing but the call preceded by a negation (eg !HasAuthority(), !(HasAuthority()) or
// !Controller.HasAuthority()). A guard statement after such a condition (eg
// if (!HasAuthority()) return;) makes all the code after it in the block run with authority, while
// partial conditions (eg !HasAuthority() && bReady) do not guarantee that.
function IsNegatedCondition(masked : string, conditionOpen : number, conditionClose : number, callOpen : number, callClose : number) : boolean
{
    // Walk backward over the call name and qualifiers (eg the Controller. of
    // !Controller.HasAuthority()), any group parentheses around the call and blanks, until the
    // negation operators. Anything else in between means the check is only part of the condition.
    let depth = 0;
    let notCount = 0;
    let foundNot = false;
    let index = callOpen - 1;

    while (index > conditionOpen)
    {
        let char = masked[index];

        if (char == ' ' || char == '\t' || char == '\r' || char == '\n' || char == '.' ||
            /[A-Za-z0-9_$]/.test(char))
        {
            --index;
        }
        else if (char == ')')
        {
            ++depth;
            --index;
        }
        else if (char == '(')
        {
            // Parenthesis that opens a group around the call, its match lies after the call.
            --depth;
            --index;
        }
        else if (char == '!')
        {
            ++notCount;
            foundNot = true;
            --index;
        }
        else
        {
            return false;
        }
    }

    // An even amount of negations cancels itself out (eg !!HasAuthority() is not negated).
    if (!foundNot || notCount % 2 == 0)
        return false;

    // The call may only be followed by blanks and the closing parentheses of the groups, anything
    // else (eg the && x of !HasAuthority() && x) means the check is only part of the condition.
    let closers = 0;
    for (let scan = callClose + 1; scan < conditionClose; ++scan)
    {
        let char = masked[scan];

        if (char == ' ' || char == '\t' || char == '\r' || char == '\n')
            continue;

        if (char != ')')
            return false;

        ++closers;
    }

    return closers + depth == 0;
}

// Finds the open brace of the block that contains the given position, skipping over the balanced
// parentheses, braces and statements between them. Returns -1 when there is no enclosing block.
function FindEnclosingBlockOpen(masked : string, fromIndex : number) : number
{
    let depth = 0;

    for (let index = fromIndex; index >= 0; --index)
    {
        let char = masked[index];

        if (char == '}' || char == ')')
        {
            ++depth;
        }
        else if (char == '{')
        {
            if (depth == 0)
                return index;

            --depth;
        }
        else if (char == '(' && depth > 0)
        {
            --depth;
        }
    }

    return -1;
}

// Checks whether a token is a statement that exits the current block or function (eg return,
// break or continue), which is what makes the code after a negated check run with authority.
function IsEarlyExitKeyword(token : string) : boolean
{
    return /^(?:return|break|continue)$/i.test(token);
}

// Moves back past any whitespace (including line endings) so that a token ends right before it.
function SkipBlanksBackward(masked : string, index : number) : number
{
    while (index >= 0 && (masked[index] == ' ' || masked[index] == '\t' || masked[index] == '\r' || masked[index] == '\n'))
        --index;
    return index;
}

// Checks whether a token is the keyword of a condition statement (eg if, while, for or switch).
function IsConditionKeyword(token : string) : boolean
{
    return /^(?:if|while|for|switch)$/i.test(token);
}

// Builds the block region from the opening and closing brace offsets, so that the region covers
// the block contents but leaves the closing brace line out.
function FindBlockRegion(masked : string, openBraceIndex : number, closeBraceIndex : number) : OffsetRegion | null
{
    let start = SkipBlanks(masked, openBraceIndex + 1);
    let end = TrimTrailingBlanks(masked, closeBraceIndex - 1);
    if (end < start)
        return null; // Block without any content.

    return { start: start, end: end };
}

// Advances past any whitespace (including line endings) so that a block region starts on the
// first character that actually belongs to the block.
function SkipBlanks(masked : string, index : number) : number
{
    while (index < masked.length && (masked[index] == ' ' || masked[index] == '\t' || masked[index] == '\r' || masked[index] == '\n'))
        ++index;
    return index;
}

// Moves back past any whitespace (including line endings) so that a block region ends on the
// last character that belongs to the block, leaving the closing brace line out.
function TrimTrailingBlanks(masked : string, index : number) : number
{
    while (index >= 0 && (masked[index] == ' ' || masked[index] == '\t' || masked[index] == '\r' || masked[index] == '\n'))
        --index;
    return index;
}

// Merges regions that overlap with each other into single larger regions.
function MergeRegions(regions : Array<OffsetRegion>) : Array<OffsetRegion>
{
    if (regions.length == 0)
        return [];

    let sorted = regions.slice().sort((first, second) => first.start - second.start);
    let merged : Array<OffsetRegion> = [];
    let current = { start: sorted[0].start, end: sorted[0].end };

    for (let index = 1; index < sorted.length; ++index)
    {
        let region = sorted[index];
        if (region.start <= current.end)
        {
            current.end = Math.max(current.end, region.end);
        }
        else
        {
            merged.push(current);
            current = { start: region.start, end: region.end };
        }
    }

    merged.push(current);
    return merged;
}
