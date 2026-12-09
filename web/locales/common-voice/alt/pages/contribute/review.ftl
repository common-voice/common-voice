## REVIEW

sc-review-lang-not-selected = Бир де тилди талдабадыгар. <profileLink>Профильердиҥ</profileLink> эптештирӱлерин кӧрӱп тилдерди талдагар.
sc-review-title = Эрмектерди ширтеер
sc-review-loading = Эрмектер јӱктелип јат...
sc-review-select-language = Эрмектерди ширтеер учун тилдерди талдагар деп сурап турус.
sc-review-no-sentences = Ширтейтен эрмектер јок. <addLink>Эрмектерди кожугар!</addLink>
sc-review-form-prompt =
    .message = Ширтелген эрмектер аткарылбады, улалтар ба?
sc-review-form-usage = Эрмекти јарадар учун оҥ јанына свайп эдигер. Јаратпай салар учун сол јанына свайп эдигер. Ӧткӱрер учун ӧрӧ свайп эдигер. <strong>Ширтеп салгандарды аткарарды ундыбагар!</strong>
# Variables:
#   $sentenceSource (Number) - Associated source the user filled out when uploading the sentence
sc-review-form-source = Тазыл: { $sentenceSource }
sc-review-form-button-reject = Јаратпай салар
sc-review-form-button-skip = Ӧткӱрер
sc-review-form-button-approve = Јарадар
# Keyboard shortcut to use to approve a sentence (sc-review-form-button-approve)
sc-review-form-button-approve-shortcut = Y
# Keyboard shortcut to use to reject a sentence (sc-review-form-button-reject)
sc-review-form-button-reject-shortcut = N
# Keyboard shortcut to use to skip a sentence (sc-review-form-button-skip)
sc-review-form-button-skip-shortcut = S
sc-review-form-keyboard-usage-custom = Клавиш колбулуларды база тузаланып болорор: { sc-review-form-button-approve-shortcut } јарадар учун, { sc-review-form-button-reject-shortcut } јаратпай салар учун, { sc-review-form-button-skip-shortcut } ӧткӱрер учун
sc-review-form-button-submit =
    .submitText = Ширтеерди божодор
# Variables:
#   $sentences (Number) - Number of sentences the user has reviewed in this session
sc-review-form-reviewed-message =
    { $sentences ->
        [0] Бир де эрмекти ширтебедигер.
        [one] 1 эрмекти ширтедигер. Быйан!
       *[other] { $sentences } эрмекти ширтедигер. Быйан!
    }
sc-review-form-review-failure = Ширтегенигерди артызып болбодыс. Катап ла эдип кӧригер.
sc-review-link = Ширтеер

## REVIEW CRITERIA

sc-criteria-modal = ⓘ Ширтеердиҥ ээжилери
sc-criteria-title = Ширтеердиҥ ээжилери
sc-criteria-make-sure = Бу эрмек бу ла ээжилер аайынча чын болорын ширтегер:
sc-criteria-item-1 = Бу эрмек јазап бичилер керек.
sc-criteria-item-2 = Бу эрмек грамматика јанынаҥ чын болор учурлу.
sc-criteria-item-3 = Бу эрмек айдылгадый болор учурлу.
sc-criteria-item-4 = Бу эрмек ээжилер аайынча чын болзо, оҥ јанындагы &quot;Јарадар&quot; кнопказына базыгар.
sc-criteria-item-5-2 = бу эрмек ӱстиндеги ээжилер аайынча чын эмес болзо, сол јанындагы &quot;јаратпай салар&quot; кнопказына базыгар. Билбей турган болзор, ээчий эрмекке ӧткӱрип улалтып болорор.
sc-criteria-item-6 = Ширтейтен эрмектер јетпезе, оноҥ до кӧп эрмектерди јуурга биске болужып беригер!
# <icon></icon> will be replace with an icon that represents review
sc-review-instruction = <icon></icon> Ширтегер, лингвистикалык ээжилер аайынча бу эрмек чын ба?
sc-review-rules-title = Бу эрмек ээжилер аайынча чын ба?
sc-review-empty-state = Бу тилде ширтейтен эрмектер эмдиги ӧйдӧ јок.
report-sc-different-language = Ӧскӧ тил
report-sc-different-language-detail = Мен ширтеп турган тилдеҥ башка тилде бичилет.
sentences-fetch-error = Эрмектер алынарда јастыра болды
review-error = Бу эрмекти ширтеерде јастыра болды
review-error-rate-limit-exceeded = Слер коркышту капшай ширтеп јадыгар. Бу эрмекти ширтеер учун лаптап кычырыгар.
# SENTENCE-COLLECTOR-REDIRECT PAGE
sc-redirect-page-title = Бисте јаан кубулталар бар
sc-redirect-page-subtitle-1 = Эрмек алаачызы тӧс Common Voice платформазына кӧчӱп јат. Эмди дезе <writeURL>эрмекти бичип болорор</writeURL> эмезе Common Voiceто <reviewURL>эрмектерди ширтеп болорор</reviewURL>.
sc-redirect-page-subtitle-2 = <matrixLink>Matrix</matrixLink>те, <discourseLink>Discord</discourseLink>то эмезе <emailLink>эл. почта</emailLink> ажыра биске сурактарыгарды бичигер.
# menu item
review-sentences = Эрмектерди ширтеер
