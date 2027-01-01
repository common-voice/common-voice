action-click = бас
action-tap = бас
contribute = туружар
review = ширтеер
skip = ӧткӱрер
shortcuts = Клавиш колболулары
clips-with-count-pluralized =
    { $count ->
        [one] <bold>{ $count }</bold> клип
       *[other] <bold>{ $count }</bold> клип
    }
goal-help-recording = Слер Common Voiceтыҥ кӱн сайынныҥ ${ $goalValue } аудио-бичиш амалулардыҥ <goalPercentage></goalPercentage> јетире једерге болуштыгар!
goal-help-validation = Слер Common Voiceтыҥ кӱн сайынныҥ ${ $goalValue } аудио-бичиш ширтеерге амадулардыҥ <goalPercentage></goalPercentage> јетире болуштыгар!
contribute-more =
    { $count ->
        [one] База ${ $count } эдерге белен бе?
       *[other] База ${ $count } эдерге белен бе?
    }
speak-empty-state = Бу тилде аудио-бичийтен эрмектер божоды...
no-sentences-for-variants = Слердиҥ тил вариантыгардыҥ эрмектери јетпестеҥ айабас! Эптӱ болзо, тилигердиҥ ӧскӧ эрмектерин кӧрӧр учун эптештирӱгерди солып болорор.
speak-empty-state-cta = Эрмектерди кожор
speak-loading-error = Ӱндейтен эрмектерди таап болбодыс. Оноҥ кӧрӱп алыгар деп сурап турус.
record-button-label = Ӱнигерди бичигер
share-title-new = Оноҥ кӧп ӱндерди табарга <bold>биске болужып берзер</bold>
keep-track-profile = Эрчимигерди профильдиҥ болужыла кӧрӱп алыгар
login-to-get-started = Баштаар учун киригер эмезе бичидип алыгар
target-segment-first-card = Слер бистиҥ биринчи амаду сегментисти эдерге болужып јадыгар
target-segment-generic-card = Слер бистиҥ амаду сегментисти эдерге болужып јадыгар
target-segment-first-banner = Common Voiceтыҥ биринчи { $locale } амаду сегментти эдерге болужыгар
target-segment-add-voice = Ӱнигерди кожуп ийер
target-segment-learn-more = Билип алар
change-preferences = Эптештирӱлерди солыыр
login-signup = Кирер / Бичидип алар
vote-yes = Эйе
vote-no = Јок
datasets = Берилтелердиҥ тизӱзи
languages = Тилдер
about = Бис керегинде
partner = Партнёрство
submit-form-action = Аткарар

## Reporting

report = Угузар
report-title = Угузу јетирип ийер
report-ask = Бу эрмекле колбулу кандый комыдалыгар бар?
report-offensive-language = Ачынчылу тил
report-offensive-language-detail = Бу эрмекте јаман эмезе ачынчылу сӧстӧр бар.
report-grammar-or-spelling = Грамматикалык / орфографиялык јастыра
report-grammar-or-spelling-detail = Бу эрмекте грамматикалык эмезе орфографиялык јастыра бар.
report-different-language = Ӧскӧ тил
report-different-language-detail = Бу эрмек мен куучындабай турган тилле бичилет.
report-difficult-pronounce = Ӱндеерге кӱч
report-difficult-pronounce-detail = Ӱндеерге кӱч сӧстӧр эмезе эрмектер бар
report-offensive-speech = Ачынчылу тил
report-offensive-speech-detail = Бу клипте коронду эмезе ачынчылу сӧстӧр бар.
report-other-comment =
    .placeholder = Шӱӱлте бичиир
success = Белен
continue = Улалтар
report-success = Угузу алынды

## Speak & Listen Shortcuts

# Must be one letter that appears in the translated { skip } string.
shortcut-skip = ӧ

## Speak Shortcuts

# Must be one letter that appears in the translated record-string inside of { shortcut-record-toggle-label }.
# Must be different from { shortcut-skip }, { shortcut-vote-yes } and { shortcut-vote-no }
shortcut-record-toggle = к
shortcut-record-toggle-label = Бичиир/Токтодор
shortcut-rerecord-toggle = [1-5]
shortcut-rerecord-toggle-label = Клипти такып бичиир
shortcut-discard-ongoing-recording = ESC
shortcut-discard-ongoing-recording-label = Улалып јаткан бичишти токтодор
shortcut-submit = Return
shortcut-submit-label = Клиптерди аткарар
request-language-text = Common Voiceто тилигерди кӧрбӧй јадыгар ба?
request-language-button = Тилди кожорго сураар

## Listen Shortcuts

# Must be one letter that appears in the translated play-string inside of { shortcut-play-toggle-label }.
# Must be different from { shortcut-skip }, { shortcut-vote-yes } and { shortcut-vote-no }
shortcut-play-toggle = о
shortcut-play-toggle-label = Ойнодор/Токтодор
# Must be one letter that appears in the { vote-yes } string.
# Must be different from { shortcut-skip }, { shortcut-vote-no } and { shortcut-play-toggle }
shortcut-vote-yes = э
# Must be one letter that appears in the { vote-no } string.
# Must be different from { shortcut-skip }, { shortcut-vote-yes } and { shortcut-play-toggle }
shortcut-vote-no = ј

## Validation criteria

contribution-criteria-nav = Ээжилер
contribution-criteria-link = Ээжилерди билип алар
contribution-criteria-page-title = Туружардыҥ ээжилерди
contribution-criteria-page-description = Ӱн-клиптерди тыҥдап та, бойыгардыҥ ӱн-клиберди јарандырар учун да нени билер керек болорын билип алыгар!
contribution-for-example = темдектезе
contribution-misreadings-title = Јастыралу кычырыштар
contribution-misreadings-description = Тыҥдап алала, ӱндеп турган текст бичиген текстле тӱҥей болорын лаптап ширтегер; Керек дезе кичинек јастыралар бар болзо јаратпай салыгар. <br />Коркышту тегин јастыралар:
contribution-misreadings-description-extended-list-1 = Бичиштиҥ бажында эмезе учында кандый да сӧсти ӱндебези.
contribution-misreadings-description-extended-list-2 = Сӧстӧрдиҥ учында јок табыштар.
contribution-misreadings-description-extended-list-3 = Бичиште јок кыскартап айдары, темдектезе "коркышту" ордына "кошту" эмезе тескери.
contribution-misreadings-description-extended-list-4 = Бичишти капшай токтодып калганчы сӧстиҥ учын ӧткӱрери.
contribution-misreadings-description-extended-list-5 = Сӧсти ӱндеер учун бирдеҥ кӧп ченелтелер.
contribution-misreadings-example-1-title = Триас чактыҥ сӱрекей јаан динозаврлары.
contribution-misreadings-example-2-title = Триас чактыҥ сӱрекей јаан динозавры.
contribution-misreadings-example-2-explanation = [«динозаврлары» деп болор учурлу]
contribution-misreadings-example-3-title = Триас чактыҥ сӱрекей јаан дин-.
contribution-misreadings-example-3-explanation = [Бичиштиҥ учына јеткелек токтоды]
contribution-misreadings-example-4-title = Триас чактыҥ сӱрекей јаан динозаврлары. Ийе.
contribution-misreadings-example-4-explanation = [Ӱндейтен текстте учуры јок сӧс ӱнделди]
contribution-misreadings-example-5-title = Кофе ичерге чыгып јадыс.
contribution-misreadings-example-6-title = Кофе ичерге чыкјадыс.
contribution-misreadings-example-6-explanation = [«Чыгып јадыс» деп болор учурлу]
contribution-misreadings-example-7-title = Бис кофе ичерге чыгып јадыс
contribution-misreadings-example-7-explanation = ["бис" деп сӧс баштап болгон текстте јок]
contribution-misreadings-example-8-title = Адару уча берди.
contribution-misreadings-example-8-explanation = [Келишпей турган контент]
contribution-varying-pronunciations-title = Јӱзӱн-башка айдары
contribution-varying-pronunciations-description = Јастыра айдылганынаҥ улам бичишти јаратпай салардаҥ озо лаптап сананып ийегер - темдектезе: Ӱндӱлерди тескире айдары, согултаны сӧстиҥ бажында эмезе учында согоры, ол эмезе суракту темдекти кӧрбӧй калары. Текши телекейде јӱзӱн-јӱӱр айдылгандары бар, кезигин байла аймагарда укпай калдыгар. Слердеҥ башка айдылганду кижилерге тоомјы кӧргӱзигер.
contribution-varying-pronunciations-description-extended = Је ӱндеечиниҥ ол сӧсти чек билбей, тескире айдып турганын бодоп турган болзор, клипти јаратпай салзар. Билбей турган болзор, ӧткӱрер кнопказына базыгар.
contribution-varying-pronunciations-example-1-title = Ол бажына берет кийдирген.
contribution-varying-pronunciations-example-1-explanation = [«Берет» деп сӧстиҥ согултазын биринчи ӱйезинде согоры чын (улу-британия), онойдо ок экинчи ӱйезинде (США)]
contribution-varying-pronunciations-example-2-title = Темдектезе: Английский тилинде «His hand was rais-ed» деп эрмек.
contribution-varying-pronunciations-example-2-explanation = Английский тилиндеги «Raised» деп сӧс јаантайын бир ле ӱйеле айдылат, экиле эмес.
contribution-background-noise-title = Фоновый табыш
contribution-background-noise-description = Машинный-ӱренчик боттордыҥ јӱзӱн-башка фоновый табыштарды јеҥип ийерин кӱӱнзеп јадыс, керек дезе коркышту тыҥ табыштар јарар - тексттиҥ баштаҥ учына јетире угарды болдыртпас болзо. Араай фоновая музыка база јарар, је кажы ла сӧсти угарды болдыртпай турган тыҥ музыка јарабас.
contribution-background-noise-description-extended = Бичиш токтой берзе, эмезе тыркыраштар (потрескиваниелер) бар болзо јаратпай салыгар, тексттиҥ ончо сӧстӧри угулбай турган болзо.
contribution-background-noise-example-1-fixed-title = <strong>[чичкириш]</strong> Триас чактыҥ сӱрекей јаан <strong>[јӧдӱл]</strong> динозаврлары.
contribution-background-noise-example-2-fixed-title = Триас чактыҥ <strong>[јӧдӱл]</strong> јаан динозаврлары.
contribution-background-noise-example-2-explanation = [Тексттиҥ кезик сӧстӧри угулбай јат]
contribution-background-noise-example-3-fixed-title = <strong>[тыркыраш]</strong> чактыҥ сӱрекей <strong>[тыркыраш]</strong> динозаврлары.
contribution-background-voices-title = Фоновые ӱндер
contribution-background-voices-description = Араай фоновый куучындар кем јок, је ӱренчи-машина текстте болбой турган сӧстӧрди билип алзын деп кӱӱнзебей турус. Текстте бичилбей турган сӧстӧр угулат болзо, ол клипти јаратпай салыгар. Кӧп сабазында бу айалга телевизор ачык болуп каларда, эмезе ӱндеечиге јуук куучын ӧткӱрилерде болуп турган.
contribution-background-voices-description-extended = Бичиш токтой берзе, эмезе тыркыраштар (потрескиваниелер) бар болзо јаратпай салыгар, тексттиҥ ончо сӧстӧри угулбай турган болзо.
contribution-background-voices-example-1-title = Триас чактыҥ сӱрекей јаан динозаврлары. <strong>[бир ле кижи ӱндеп јат]</strong>
contribution-background-voices-example-1-explanation = Келип јадыҥ ба? <strong>[ӧскӧ кижи кыйгырат]</strong>
contribution-volume-title = Табыш кеми
contribution-volume-description = Ӱндеечилердиҥ аразында јӱзӱн-башка табыш кемдери (громкость) болордоҥ айабас. Јӱк ле табыш кеми андый тыҥ, бичиш токтой берзе јаратпай салыгар, ол эмезе (оноҥ до кӧп болуп турган учурал) ӱндеечиниҥ ӱни андый араай, чек нени де угулбай јат текстти кычырбастаҥ ла.
contribution-reader-effects-title = Кычыраачыныҥ эффекттери
contribution-reader-effects-description = Ӱндеечилер кӧп сабазында бойыныҥ кеминде тексттерди ӱндеп турган. Кезикте саҥ башка бичиштерди јарадып болорор: кыйгырып, шымыранып эмезе «драматический» ӱнле ӱнделип турган тексттер. Сурап турус, кӱӱлеп (кожоҥдоп) ӱнделген эмезе компьютерле тӧзӧлгӧн бичиштерди јаратпай салыгар.
contribution-just-unsure-title = Тегин ле билбей турганар ба?
contribution-just-unsure-description = Бу ээжилер јартабай турган кандый да учурал келишсе, бойыгардыҥ санаалу шӱӱлтегерле ӱнигерди беригер. Чындап ла шӱӱп болбос болзор, ӧткӱрер кнопказына базып ээчий бичишке ӧткӱригер.
see-more = <chevron></chevron>Кӧптӧдӧ кӧрӧр
see-less = <chevron></chevron>Оноҥ ас кӧрӧр
