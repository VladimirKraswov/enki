import unittest

from services.asr.developer_terms import normalize_developer_dictation as normalize


class DeveloperTermsTests(unittest.TestCase):
    def test_small_instrumental_numbers_only_in_prose(self):
        self.assertEqual(normalize('Под 3 точками, между 2 окнами с 4 файлами.'), 'Под тремя точками, между двумя окнами с четырьмя файлами.')
        for s in ['порт 8080, 3 рубля, версия 2.3', '«под 3 точками»', '`с 4 файлами`', 'с 3.5 файлами', 'с 3 API']:
            self.assertEqual(normalize(s),s)

    def test_corrects_known_spellings_only_and_is_idempotent(self):
        source = 'Используй ТАЙПСКРИПТ, вебсокет и джесон. Запусти докер Компоуз.'
        expected = 'Используй TypeScript, WebSocket и JSON. Запусти Docker Compose.'
        self.assertEqual(normalize(source), expected)
        self.assertEqual(normalize(expected), expected)
        self.assertEqual(normalize('гитхаб акшенс; постгрескьюэл и кубернетес.'),
                         'GitHub Actions; PostgreSQL и Kubernetes.')

    def test_does_not_guess_missing_names_or_rewrite_literals(self):
        for text in ('пост GR и кью', 'SSHTP API', 'гитхаб', 'вебсокеты',
                     '«джесон», `вебсокет`, "тайпскрипт"',
                     'https://вебсокет.test /джесон name.вебсокет.json', ''):
            with self.subTest(text=text):
                self.assertEqual(normalize(text), text)

    def test_joins_separate_digits_after_explicit_port_cue(self):
        self.assertEqual(normalize('Подключись на порт 8 0 8 0.'), 'Подключись на порт 8080.')
        self.assertEqual(normalize('На порту 4\t4 3'), 'На порту 443')
        self.assertEqual(normalize('порт 6 5 5 3 5'), 'порт 65535')

    def test_preserves_ambiguous_numbers_and_exact_literals(self):
        for text in ('порт 80 80.', 'на порту 44 3.', 'порт 0 8 0', 'порт 6 5 5 3 6',
                     'порт 8 0 8 0 1 2', 'порт 8 0 8 0/1', 'порт 8 0 8 0.01',
                     'порт 8 0 `пример`', 'порт 8 0 и 9 0', 'порт 8 0 — 9 0',
                     'IP-адрес 192.168.1.5, порт 8080, версия 2.0.227.',
                     'Встреча в 15:30, цена — 1250 рублей.', 'Проверяем Окей.'):
            with self.subTest(text=text):
                self.assertEqual(normalize(text), text)
