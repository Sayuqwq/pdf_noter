"""Conservative pre-publication feedback. Linguistic completeness still needs the Agent's review."""

import re
import unicodedata
from difflib import SequenceMatcher

from translation_literals import missing_literals


KEEP_REASONS = ('identifier', 'proper-name', 'formula', 'other-language', 'shared-term')
WORDS = re.compile(r"[^\W\d_]+(?:['’][^\W\d_]+)?", re.UNICODE)
EN_CUES = set("""a an the by for from in into on of with to as at and or if when that this these those
    is are was were has have had can cannot must may should will would could shall be been being
    which your their its each using through function returns calling following value""".split())
SCRIPTS = dict.fromkeys('en de fr es it pt nl pl tr sv vi id'.split(),'LATIN')
SCRIPTS.update(zh='HAN', ja='JAPANESE', ko='KOREAN', ru='CYRILLIC', uk='CYRILLIC',
               ar='ARABIC', fa='ARABIC', el='GREEK', he='HEBREW', hi='DEVANAGARI', th='THAI')


def looks_like_name(words):
    return any(w.istitle() or w.isupper() for w in words) and all(
        w.istitle() or w.isupper() or w.lower() in {'of','for','and','the','in','on'} for w in words)


def script_letters(value, script):
    names = {'HAN':('CJK ', 'IDEOGRAPHIC '), 'JAPANESE':('CJK ', 'HIRAGANA ', 'KATAKANA '),
             'KOREAN':('HANGUL ', 'CJK ')}.get(script,(script+' ',))
    return any(c.isalpha() and unicodedata.name(c,'').startswith(names) for c in value)


def without_literals(value, tokens):
    for token in sorted(set(tokens), key=len, reverse=True):
        if token:
            value = value.replace(token,' ')
    return value


def issue(code, hint, excerpt=''):
    return {'code':code, 'hint':hint, 'excerpt':excerpt[:240]}


def check_translation(segment, entry, source, target):
    source, target = source.split('-')[0].lower(), target.split('-')[0].lower()
    tokens = segment.get('protectedTokens',[])
    original = segment['text']
    prose = without_literals(original,tokens)
    words = WORDS.findall(prose)
    lowered = [word.casefold() for word in words]
    english_sentence = source == 'en' and len(words) >= 4 and bool(EN_CUES.intersection(lowered))
    src_script, dst_script = SCRIPTS.get(source), SCRIPTS.get(target)
    if entry.get('keep'):
        reason = entry.get('reason')
        if reason not in KEEP_REASONS:
            return issue('keep-reason-required','整段确需原样保留时，请填写 reason。含源语言说明的段落请提交 text。', original)
        if reason == 'other-language':
            tag = entry.get('language','')
            if (not re.fullmatch(r'[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*',tag)
                    or tag.split('-')[0].lower() == source):
                return issue('identify-language','请填写原段实际使用的其他语言代码 language，或翻译源语言正文。',original)
            if source == 'en' and len(EN_CUES.intersection(lowered)) >= 3:
                return issue('source-prose','段内包含明显的英语正文，请翻译该部分并保留其他语言。',original)
        elif english_sentence and source != target and not (reason == 'proper-name' and looks_like_name(words)):
            return issue('source-prose','请翻译标识符、名称或公式前后的整句说明。', original)
        elif reason == 'shared-term' and len(words) > 3 and source != target:
            return issue('source-prose','shared-term 仅用于两种语言写法相同的短术语。',original)
        return None
    translated = entry['text']
    if any(ord(c)<32 and c not in '\r\n\t' for c in translated) or '\ufffd' in translated:
        return issue('invalid-text','请用有效的 Unicode 文字重新提交译文。')
    missing = missing_literals(translated,tokens)
    if missing:
        return issue('protected-literals','请补回列出的文字，并保留所需次数。',
                     ' · '.join('%s × %d' % (token,count) for token,count in missing.items()))
    if ' '.join(original.split()).casefold() == ' '.join(translated.split()).casefold():
        return issue('unchanged-source','请翻译整段；确属名称、其他语言或共用术语时请提交 keep 和具体原因。',original)
    body = without_literals(translated,tokens)
    if (src_script and dst_script and src_script != dst_script and words
            and not script_letters(body,dst_script)):
        return issue('target-language-missing','去掉技术标识符后未见目标语言正文，请核对整段译文。',original)
    if (source == 'en' and target in ('zh','ja','ko') and len(words) >= 35 and
            sum(script_letters(c,dst_script) for c in body) < len(words)//10):
        return issue('possible-omission','长段落只留下很短的目标语言说明，请逐句核对并补全。',original)
    if source != target and src_script in ('LATIN','CYRILLIC','GREEK'):
        # Check contiguous source words, discounting quoted names and identifiers.
        # For languages sharing a script, require a longer unchanged clause.
        limit = 8 if src_script == dst_script else (3 if source == 'en' else 5)
        copied = WORDS.findall(body)[:850]
        candidates = [w.casefold() for w in copied]
        if len(lowered) >= limit and len(candidates) >= limit:
            matcher = SequenceMatcher(None,lowered[:850],candidates)
            for match in matcher.get_matching_blocks():
                run = copied[match.b:match.b+match.size]
                if match.size < limit or looks_like_name(run):
                    continue
                if source != 'en' or any(w.lower() in EN_CUES and w.islower() for w in run):
                    return issue('copied-source-phrase','原句中的说明仍成串出现在译文里，请翻译该短语并保留技术名称。',' '.join(run))
    if src_script in ('HAN','JAPANESE') and dst_script and dst_script not in ('HAN','JAPANESE','KOREAN'):
        for m in re.finditer(r'[\u3040-\u30ff\u3400-\u9fff]{10,}',body):
            if m[0] in prose:
                return issue('copied-source-phrase','请核对并翻译这段保留下来的源语言正文。',m[0])
    return None
