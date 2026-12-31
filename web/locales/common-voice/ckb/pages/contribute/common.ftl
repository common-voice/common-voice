action-click = کرتە
action-tap = پەنجە لێدان
contribute = بەشداریکردن
review = پێداچوونەوە
skip = تێپەڕاندن
shortcuts = قەدبڕەکان
clips-with-count-pluralized =
    { $count ->
        [one] <bold>{ $count }</bold> کلدپ
       *[other] <bold>{ $count }</bold> کلیپ
    }
goal-help-recording = تۆ یارمەتی دەنگی گشتیت داوە بگات بە <goalPercentage></goalPercentage> لە ئامانجی زەبت کردنی { $goalValue } رۆژانە.
goal-help-validation = تۆ یارمەتی دەنگی گشتیت داوە بگات بە <goalPercentage></goalPercentage> لە ئامانجی سەلماندنی { $goalValue } رۆژانە.
contribute-more =
    { $count ->
        [one] ئامادەی کە { $count }دانەی دەکەش ئەنجام بدەی؟
       *[other] ئامادەی کە { $count }دانەی دەکەش ئەنجام بدەی؟
    }
speak-empty-state = ئێستا رەستەی دیکەی ئەم زمانەمان نییە بۆ تۆمارکردن...
speak-empty-state-cta = بەخشینی ڕستە
speak-loading-error = نەمانتوانی هیچ ڕستەیەک دەستبخەین بۆ ئەوەی بیخوێنیتەوە. تکایە دواتر تاقی بکەرەوە.
record-button-label = دەنگت تۆمار بکە
share-title-new = <bold>یارمەتیمان بدە</bold> دەنگی زیاتر پەیدا کەین
keep-track-profile = پێشکەوتنی خۆت بە درووستکردنی پڕۆفایلێک ببینە
login-to-get-started = بچۆژوورەوە یان هەژمار درووست بکە بۆ دەست پێکردن
target-segment-first-card = تۆ خەریکی لە یەکەمین بەشی ئامانجمان بەشداری دەکەی
target-segment-generic-card = تۆ بەشداری دەکەیت لە بەشی بەئامانجکراو
target-segment-first-banner = یارمەتی بدە کە یەکەمین بەشی ئامانجی دەنگی گشتی بۆ { $locale } درووست بکەین
target-segment-add-voice = دەنگی خۆت زیاد کە
target-segment-learn-more = زیاتر بزانە
change-preferences = گۆڕینی هەڵبژاردەکان
login-signup = چوونەژوورەوە / خۆتۆمارکردن
vote-yes = بەڵێ
vote-no = نەخێر
datasets = داتاسێتەکان
languages = زمانەکان
about = دەربارە
partner = هاوبەش
submit-form-action = پێشکەشکردن

## Reporting

report = ڕاپۆرت
report-title = ناردنی ڕاپۆرت
report-ask = لەگەڵ ئەم ڕستەیە توشی چ دژوارییەک بووی؟
report-offensive-language = زمانی ناشایست
report-offensive-language-detail = ئەم ڕستەیە زمانێکی ناشایست یان بێ ئەدەبیانەی هەیە
report-grammar-or-spelling = هەڵەی ڕێزمانی/ڕێنووسی
report-grammar-or-spelling-detail = ئەم ڕستەیە هەڵەی نووسین یان دەستووری هەیە
report-different-language = زمانی جیاواز
report-different-language-detail = ئەمە بە زمانێکی جیاواز لەوەی من قسەی پێ دەکەم نووسراوە
report-difficult-pronounce = وتنی ئەمە دژوارە
report-difficult-pronounce-detail = ئەمە وشەهایێکی هەیە کە وتنی دژوارە
report-offensive-speech = قسەی هێرشبەرانە
report-offensive-speech-detail = ئەم کلیپە زمانێکی ناخۆش یان ڕسواکەری تێدایە
report-other-comment =
    .placeholder = لێدوان
success = سەرکەوتن
continue = بەردەوام
report-success = ڕاپۆرتی تۆ ناردرا

## Speak & Listen Shortcuts

# Must be one letter that appears in the translated { skip } string.
shortcut-skip = s

## Speak Shortcuts

# Must be one letter that appears in the translated record-string inside of { shortcut-record-toggle-label }.
# Must be different from { shortcut-skip }, { shortcut-vote-yes } and { shortcut-vote-no }
shortcut-record-toggle = r
shortcut-record-toggle-label = تۆمار/ڕاگرتن
shortcut-rerecord-toggle = [٥-١]
shortcut-rerecord-toggle-label = تۆماری دووبارە
shortcut-discard-ongoing-recording = ESC
shortcut-discard-ongoing-recording-label = ئەم تۆمارە فڕێدە
shortcut-submit = گەڕانەوە
shortcut-submit-label = ناردنی دەنگەکان
request-language-text = زمانی خۆت لە دەنگی گشتی نابینیت؟
request-language-button = داواکردنی زمان

## Listen Shortcuts

# Must be one letter that appears in the translated play-string inside of { shortcut-play-toggle-label }.
# Must be different from { shortcut-skip }, { shortcut-vote-yes } and { shortcut-vote-no }
shortcut-play-toggle = p
shortcut-play-toggle-label = پەخش/ڕاگرتن
# Must be one letter that appears in the { vote-yes } string.
# Must be different from { shortcut-skip }, { shortcut-vote-no } and { shortcut-play-toggle }
shortcut-vote-yes = y
# Must be one letter that appears in the { vote-no } string.
# Must be different from { shortcut-skip }, { shortcut-vote-yes } and { shortcut-play-toggle }
shortcut-vote-no = n

## Validation criteria

contribution-criteria-nav = پێوەر
contribution-criteria-link = لە پێوەری بەشداریکردن تێبگە
contribution-criteria-page-title = چوارچێوەی بەشداری
contribution-for-example = بۆ نموونە
contribution-misreadings-title = خراپ خوێندنەوەکان
contribution-misreadings-description-extended-list-1 = ونبوونی <strong>'ئەی' </strong> یان <strong> 'کە'</strong> لە سەرەتای تۆمارکردندا.
contribution-misreadings-description-extended-list-2 = ونبوونی <strong>ی</strong> لە کۆتایی وشەدا.
contribution-misreadings-description-extended-list-5 = دانی چەند هەوڵێک بۆ خوێندنەوەی وشەیەک.
contribution-misreadings-example-1-title = دایناسۆرە زەبەلاحەکانی سەردەمی تریاسی.
contribution-misreadings-example-2-title = دایناسۆرە زەبەلاحەکەی سەردەمی تریاسی.
contribution-misreadings-example-2-explanation = [دەبێت ‘دایناسۆرەکان’ بێت]
contribution-misreadings-example-3-title = دایناسۆرە زەبەلاحەکانی سەردەمی تریاسـ-
contribution-misreadings-example-3-explanation = [تۆمارکردنەکە پچڕا بەرلە کۆتایی دوایین وشە]
contribution-misreadings-example-4-explanation = [زیاتر تۆمارکراوە وەک لە دەقی پێویست]
contribution-misreadings-example-5-title = ئێمە دەچینە دەرەوە بۆ خواردنەوەی قاوە.
contribution-misreadings-example-6-title = ئێمە دەچینە دەرەوە بۆ خواردنەوەی قاوە.
contribution-misreadings-example-6-explanation = [پێویستە "ئێمە" بێت]
contribution-misreadings-example-7-title = ئێمە دەچینە دەرەوە بۆ خواردنەوەی قاوە.
contribution-misreadings-example-7-explanation = [لە دەقی بنەڕەتدا 'ئەی' تێدا نییە]
contribution-misreadings-example-8-explanation = [ناوەرۆکی ناهاوتا]
contribution-varying-pronunciations-title = دەربڕینی گۆڕاو
contribution-varying-pronunciations-description = وریابە پێش ئەوەی کلیپێک ڕەت بکەیتەوە بەو پاساوەی کە خوێنەر وشەیەکی بە هەڵە گوتووە، سترێسەکەی لە شوێنێکی هەڵەدا داناوە، یان بە ڕواڵەت نیشانەیەکی پرسیاری پشتگوێ خستووە. لە سەرانسەری جیهاندا جۆرەها بێژەکردن بەکاردەهێنرێت، کە ڕەنگە هەندێکیان لە کۆمەڵگەی ناوخۆیی خۆتدا نەتبیستبێت. تکایە پەراوێزێکی پێزانین بۆ ئەو کەسانە دابنێن کە ڕەنگە جیاواز لە تۆ قسە بکەن.
contribution-varying-pronunciations-description-extended = لە لایەکی دیکەوە ئەگەر پێت وایە ڕەنگە خوێنەر پێشتر هەرگیز تووشی وشەکە نەبووبێت، و تەنیا پێشبینییەکی هەڵە لە بێژەکردنەکەی دەکات، تکایە ڕەتی بکەرەوە. ئەگەر دڵنیا نیت، دوگمەی skip بەکاربهێنە.
contribution-varying-pronunciations-example-1-title = بێرییەکی کردووەتە سەری.
contribution-varying-pronunciations-example-2-title = دەستی بەرزکردەوە
contribution-background-noise-title = ژاوەژاوی پشتەوە
contribution-background-noise-description = ئێمە دەمانەوێت ئەلگۆریتمەکانی فێربوونی ئامێر بتوانن مامەڵە لەگەڵ ژاوەژاوی جۆراوجۆری پاشبنەمادا بکەن، تەنانەت دەتوانرێت دەنگە تاڕادەیەک بەرزەکان قبوڵ بکرێت بە مەرجێک ڕێگریت لێ نەکات لە بیستنی تەواوی دەقەکە. مۆسیقای پاشبنەمای بێدەنگ باشە؛ مۆسیقایەک بە دەنگێکی بەرزەوە کە ڕێگریت لێبکات لە بیستنی هەر وشەیەک و هەموو وشەیەک نییە.
contribution-background-noise-description-extended = ئەگەر دەنگی تۆمارەکە پچڕپچڕ بوو، یان خشەخش و تەقەتەقی تێدا بوو، ڕەتی بکەرەوە، مەگەر ئەوەی هێشتا بتوانرێت تەواوی دەقەکە ببیسترێت.
contribution-background-noise-example-1-fixed-title = <strong>[پژمین]</strong> دایناسۆرە زەبەلاحەکانی سەردەمی <strong>[کۆکە]</strong> تریاسی.
contribution-background-noise-example-2-fixed-title = داینا زەبەلاحەکانی <strong>[کۆکە]</strong> سەردەمی تریاسی.
contribution-background-noise-example-2-explanation = [بەشێکی دەقەکە نابیسترێت]
contribution-background-noise-example-3-fixed-title = <strong>[خشەخش]</strong> دایناسۆرە زەبەلاحەکانی <strong>[خشەخش]</strong> ـریاسی.
contribution-background-voices-title = دەنگەکانی پشتەوە
contribution-background-voices-description = غەڵبەغەڵبێکی هێمنی پشتەوە ئاساییە، بەڵام نامانەوێت دەنگی کەسانی تر تێکەڵ بێت کە ببێتە هۆی ئەوەی ئەلگۆریتمەکانی ئامێرەکە ئەو وشانە بناسنەوە کە لە دەقە نووسراوەکەدا نین. ئەگەر جگە لە وشەکانی دەقەکە گوێت لە وشەی ڕوون و جیاکراوەی تر بوو، دەبێت تۆمارەکە ڕەت بکرێتەوە. بەزۆری ئەمە کاتێک ڕوودەدات کە تەلەفزیۆن پێکرابێت، یان گفتوگۆیەک لە نزیکەوە هەبێت.
contribution-background-voices-description-extended = ئەگەر دەنگی تۆمارەکە پچڕپچڕ بوو، یان خشەخش و تەقەتەقی تێدا بوو، ڕەتی بکەرەوە، مەگەر ئەوەی هێشتا بتوانرێت تەواوی دەقەکە ببیسترێت.
contribution-background-voices-example-1-title = دایناسۆرە زەبەلاحەکانی سەردەمی تریاسی. <strong>[بە دەنگی یەک کەس خوێندراوەتەوە]</strong>
contribution-background-voices-example-1-explanation = دێیت؟ <strong>[لە لایەن کەسێکی ترەوە بانگ دەکرێت]</strong>
contribution-volume-title = ئاستی دەنگ
contribution-volume-description = جیاوازیی سروشتی لە ئاستی دەنگی خوێنەرەکاندا دەبێت. تەنیا لە حاڵەتێکدا ڕەتی بکەرەوە کە دەنگەکە هێندە بەرز بێت ببێتە هۆی پچڕان و تێکچوونی تۆمارەکە، یان (کە ئەمەیان باوترە) هێندە نزم بێت کە نەتوانیت بێ سەیرکردنی دەقە نووسراوەکە تێبگەیت چی دەگوترێت.
contribution-reader-effects-title = کاریگەرییەکانی خوێنەر
contribution-reader-effects-description = زۆربەی تۆمارەکان هی ئەو کەسانەن کە بە دەنگی سروشتی خۆیان قسە دەکەن. دەتوانیت جارجارە ئەو تۆمارە نائاساییانەش پەسەند بکەیت کە بە هاوارکردن، یان بە چرپە، یان بە ئاشکرا بە دەنگێکی 'دراماتیکی' (وەک نواندن) دەخوێندرێنەوە. تکایە ئەو تۆمارانە ڕەت بکەرەوە کە بە گۆرانی دەگوترێن، هەروەها ئەوانەش کە بە دەنگی دروستکراوی کۆمپیوتەر دەخوێندرێنەوە.
contribution-just-unsure-title = دڵنیا نیت؟
contribution-just-unsure-description = ئەگەر ڕووبەڕووی شتێک بوویتەوە کە ئەم ڕێنماییانە نایگرنەوە، تکایە بەپێی باشترین هەڵسەنگاندنی خۆت دەنگ بدە. ئەگەر بەڕاستی نەتتوانی بڕیار بدەیت، دوگمەی تێپەڕاندن بەکاربهێنە و بڕۆ بۆ تۆمارەکەی دواتر.
see-more = <chevron></chevron>زیاتر ببینە
see-less = <chevron></chevron>کەمتر ببینە
