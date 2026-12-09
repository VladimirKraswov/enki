"""Local, deterministic spelling corrections for Russian developer dictation."""
import re

TERMS = {
    'докер компоуз': 'Docker Compose',
    'гитхаб акшенс': 'GitHub Actions',
    'тайпскрипт': 'TypeScript',
    'вебсокет': 'WebSocket',
    'джесон': 'JSON',
    'постгрескьюэл': 'PostgreSQL',
    'кубернетес': 'Kubernetes',
}
# Don't rewrite quoted strings or code spans, URLs, dotted names and paths.
LITERALS = re.compile(r'(`[^`\n]*`|«[^»\n]*»|"[^"\n]*")')
TERM = re.compile(
    r'(?<![\w./@:\\-])(?:' + '|'.join(map(re.escape, TERMS)) + r')(?![\w/@:\\-]|\.[\w/])',
    re.IGNORECASE,
)
# Accept only a complete run of 2–5 separately recognized ASCII digits, after
# a singular port cue and before sentence punctuation or the end of the clip.
# Grouped numbers, signs, ranges, addresses and ordinary prose are not parsed.
PORT = re.compile(
    r'(?<![\w./@:\\-])(порт(?:у|е)?[ \t]+)([1-9](?:[ \t]+[0-9]){1,4})'
    r'(?=[ \t]*(?:[.!?](?![\w./])|$))', re.IGNORECASE,
)


def normalize_developer_dictation(text: str) -> str:
    chunks = LITERALS.split(text)
    for i in range(0, len(chunks), 2):
        chunk = chunks[i]

        def port(match):
            if i + 1 < len(chunks) and not chunk[match.end():].strip():
                return match[0]  # a quoted span follows, not the end of the clip
            digits = ''.join(match[2].split())
            return match[1] + digits if int(digits) <= 65535 else match[0]

        chunks[i] = TERM.sub(lambda m: TERMS[m[0].lower()], PORT.sub(port, chunk))
    return ''.join(chunks)
