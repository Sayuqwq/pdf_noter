"""Literal fragments which must survive a translation in any target word order."""

from collections import Counter
import re


def missing_literals(target, tokens):
    required = Counter(t for t in tokens if t)
    if not required:
        return required
    patterns = []
    for token in sorted(required, key=len, reverse=True):
        word = re.escape(token)
        if re.match('[A-Za-z0-9_]',token[0]):
            word = r'(?<![A-Za-z0-9_])' + word
        if re.match('[A-Za-z0-9_]',token[-1]):
            word += r'(?![A-Za-z0-9_])'
        patterns.append(word)
    return required - Counter(re.findall('|'.join(patterns), target))


def preserves_literals(target, tokens):
    return not missing_literals(target,tokens)
