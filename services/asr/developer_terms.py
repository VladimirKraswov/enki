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


# Restrict inflection to explicit instrumental constructions. In particular,
# never convert a version, port, amount, unit or an arbitrary numeric value.
INSTRUMENTAL = re.compile(
    r'(?<![\w./@:\\-])((?:под|между|над|перед|с) +)([234])(?= +(?:точками|окнами|файлами|словами|проектами|кнопками|строками|папками|предложениями|потоками|моделями|серверами|устройствами|вариантами|задачами|шагами)\b)',
    re.IGNORECASE,
)
INSTRUMENTAL_WORDS = {'2': 'двумя', '3': 'тремя', '4': 'четырьмя'}


def normalize_developer_dictation(text: str) -> str:
    chunks = LITERALS.split(text)
    for i in range(0, len(chunks), 2):
        chunk = INSTRUMENTAL.sub(lambda m: m[1] + INSTRUMENTAL_WORDS[m[2]], chunks[i])

        def port(match):
            if i + 1 < len(chunks) and not chunk[match.end():].strip():
                return match[0]  # a quoted span follows, not the end of the clip
            digits = ''.join(match[2].split())
            return match[1] + digits if int(digits) <= 65535 else match[0]

        chunks[i] = TERM.sub(lambda m: TERMS[m[0].lower()], PORT.sub(port, chunk))
    return ''.join(chunks)
