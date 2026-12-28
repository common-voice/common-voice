## REVIEW

sc-review-lang-not-selected = Ешбір тіл таңдалмаған. Тілдерді таңдау үшін <profileLink>Профиль</profileLink> бетіне өтіңіз.
sc-review-title = Сөйлемдерді тексеру
sc-review-loading = Сөйлемдер жүктелуде…
sc-review-select-language = Сөйлемдерді тексеру үшін тілді таңдаңыз.
sc-review-no-sentences = Тексеретін сөйлемдер жоқ. <addLink>Тағы сөйлемдер қосыңыз!</addLink>
sc-review-form-prompt =
    .message = Тексеру нәтижелері жіберілген жоқ. Сонда да шығу керек пе?
sc-review-form-usage = Сөйлемді мақұлдау үшін оңға, қабылдамау үшін солға, өткізіп жіберу үшін жоғары сырғытыңыз. <strong>Тексеру нәтижелерін жіберуді ұмытпаңыз!</strong>
# Variables:
#   $sentenceSource (Number) - Associated source the user filled out when uploading the sentence
sc-review-form-source = Дереккөз: { $sentenceSource }
sc-review-form-button-reject = Қабылдамау
sc-review-form-button-skip = Өткізіп жіберу
sc-review-form-button-approve = Мақұлдау
# Keyboard shortcut to use to approve a sentence (sc-review-form-button-approve)
sc-review-form-button-approve-shortcut = М
# Keyboard shortcut to use to reject a sentence (sc-review-form-button-reject)
sc-review-form-button-reject-shortcut = А
# Keyboard shortcut to use to skip a sentence (sc-review-form-button-skip)
sc-review-form-button-skip-shortcut = Т
sc-review-form-keyboard-usage-custom = Пернетақтадан да басқара аласыз: мақұлдау үшін { sc-review-form-button-approve-shortcut }, қабылдамау үшін { sc-review-form-button-reject-shortcut }, өткізіп жіберу үшін { sc-review-form-button-skip-shortcut } пернесін басыңыз.
sc-review-form-button-submit =
    .submitText = Тексеруді аяқтау
# Variables:
#   $sentences (Number) - Number of sentences the user has reviewed in this session
sc-review-form-reviewed-message =
    { $sentences ->
        [0] Бірде-бір сөйлем тексерілген жоқ.
        [one] 1 сөйлем тексерілді. Рақмет!
       *[other] { $sentences } сөйлем тексерілді. Рақмет!
    }
sc-review-form-review-failure = Тексеру нәтижелерін сақтау мүмкін болмады. Кейінірек қайталап көріңіз.
sc-review-link = Тексеру

## REVIEW CRITERIA

sc-criteria-modal = ⓘ Тексеру талаптары
sc-criteria-title = Тексеру талаптары
sc-criteria-make-sure = Сөйлемнің мына талаптарға сай екенін тексеріңіз:
sc-criteria-item-1 = Сөйлемдегі сөздер дұрыс жазылуы керек.
sc-criteria-item-2 = Сөйлем грамматика ережелеріне сай болуы керек.
sc-criteria-item-3 = Сөйлемді дауыстап оқуға болатындай болуы керек.
sc-criteria-item-4 = Сөйлем талапқа сай болса, оң жақтағы &quot;Мақұлдау&quot; батырмасын басыңыз.
sc-criteria-item-5-2 = Сөйлем осы талаптарға сай болмаса, сол жақтағы &quot;Қабылдамау&quot; батырмасын басыңыз. Күмәндансаңыз, оны өткізіп жіберіп, келесі сөйлемге өте аласыз.
sc-criteria-item-6 = Тексеретін сөйлемдер таусылса, көбірек сөйлем жинауға көмектесіңіз!
# <icon></icon> will be replace with an icon that represents review
sc-review-instruction = Тексеріңіз <icon></icon> Сөйлем тіл ережелеріне сай ма?
sc-review-rules-title = Сөйлем нұсқауларға сай ма?
sc-review-empty-state = Бұл тілде әзірге тексеретін сөйлем жоқ.
report-sc-different-language = Басқа тіл
report-sc-different-language-detail = Сөйлем мен тексеріп отырған тілден басқа тілде жазылған.
sentences-fetch-error = Сөйлемдерді алу кезінде қате шықты
review-error = Сөйлемді тексеру кезінде қате шықты
review-error-rate-limit-exceeded = Тексеруді тым жылдам орындап жатырсыз. Сөйлемнің дұрыстығына көз жеткізу үшін оны мұқият оқып шығыңыз.
# SENTENCE-COLLECTOR-REDIRECT PAGE
sc-redirect-page-title = Жобаға елеулі өзгерістер енгізіп жатырмыз
sc-redirect-page-subtitle-1 = Сөйлем жинағыш Common Voice негізгі платформасына көшеді. Енді сөйлемдерді Common Voice жобасында <writeURL>жаза</writeURL> және жіберілген сөйлемдерді жеке-жеке <reviewURL>тексере</reviewURL> аласыз.
sc-redirect-page-subtitle-2 = Сұрақтарыңызды <matrixLink>Matrix</matrixLink>, <discourseLink>Discourse</discourseLink> немесе <emailLink>эл. пошта</emailLink> арқылы жіберіңіз.
# menu item
review-sentences = Сөйлемдерді тексеру
