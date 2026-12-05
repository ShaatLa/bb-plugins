import { describe, expect, it } from 'vitest';
import { defaultChoices } from './answer-choices';

describe('default answer choices', () => {
  it.each([
    ['Откройте тестовую страницу и введите учебный код. Сообщите, когда она подтвердит вход или покажет ошибку.', ['Готово', 'Не получилось'], 'Не получилось'],
    ['Open the test page and enter the example code. Let me know when it confirms sign-in or shows an error.', ['Done', "Couldn't do it"], "Couldn't do it"],
    ['Проверьте вход и сообщите результат.', ['Готово', 'Не получилось'], 'Не получилось'],
    ['Check sign-in and report the result.', ['Done', "Couldn't do it"], "Couldn't do it"],
  ] as const)('offers a completion report for %s', (question, options, failure) => {
    expect(defaultChoices(question)).toEqual({ options, failure });
  });

  it.each([
    ['Черновик или сразу в работу?', ['Черновик', 'сразу в работу']],
    ['Оставить как есть или переделать?', ['Оставить как есть', 'переделать']],
    ['Should we deploy now or wait?', ['deploy now', 'wait']],
    ['Should we use Postgres or SQLite?', ['Postgres', 'SQLite']],
    ['Use main or develop?', ['main', 'develop']],
    ['Вы хотите продолжить или остановиться?', ['продолжить', 'остановиться']],
    ['Which option: blue or green?', ['blue', 'green']],
    ['Мы закончили проверку. Продолжить?', ['Да', 'Нет']],
    ['Сможем ли мы продолжить?', ['Да', 'Нет']],
    ['The staging checks have finished. Can we continue?', ['Yes', 'No']],
    ['Ship it?', ['Yes', 'No']],
    ['Can you confirm whether the deploy worked?', ['Yes', 'No']],
    ['Can you tell me if it failed?', ['Yes', 'No']],
    ['Please confirm if the build is ready?', ['Yes', 'No']],
    ['Please let me know if it worked?', ['Yes', 'No']],
    ['Разрешаете один раз сохранить макет и закрыть его без проверки? Для этого режима допуск не нужен.', ['Да', 'Нет']],
    ['Делать так?', ['Да', 'Нет']],
    ['Подтверждаете удаление черновика?', ['Да', 'Нет']],
    ['Summary: after checking the logs, should we retry?', ['Yes', 'No']],
  ] as const)('keeps the language and literal choices in %s', (question, options) => {
    expect(defaultChoices(question)).toEqual({ options });
  });

  it.each([
    'Откройте тестовую страницу. Сообщите код.',
    'Open the test page. Send me the link.',
    'Пришлите ссылку или номер.',
    'Can you send me the code?',
    'Will you send me the code?',
    'Можете прислать ссылку?',
    'Какую ветку использовать?',
    'When is the maintenance window?',
    'What else do we need or want?',
    'Как думаешь?',
    'Thoughts?',
    'A or B or C?',
    'Merge the PR (e.g. main) or close it?',
    'Could you tell me when it will finish?',
    'Уже проверили? Продолжить?',
    'Did the tests pass? Should we continue?',
    'Note: please send me the code? Extra context follows.',
    'Выбор: какой цвет использовать? Детали ниже.',
  ])('leaves %s open-ended', question => {
    expect(defaultChoices(question)).toEqual({ options: [] });
  });
});
