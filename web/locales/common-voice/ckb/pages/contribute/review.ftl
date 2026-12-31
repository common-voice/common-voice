## REVIEW

sc-review-lang-not-selected = هیچ زمانێکت هەڵنەبژاردووە. تکایە بڕۆ بۆ <profileLink>پڕۆفایلەکەت</profileLink> بۆ هەڵبژاردنی زمانەکان.
sc-review-title = پێداچوونەوەی ڕستەکان
sc-review-loading = بارکردنی ڕستەکان...
sc-review-select-language = تکایە زمانێک هەڵبژێرە بۆ پێداچوونەوەی ڕستەکان.
sc-review-no-sentences = هیچ ڕستەیەک بۆ پێداچوونەوە نییە. <addLink>هەر ئێستا ڕستەی زیاتر زیاد بکە!</addLink>
sc-review-form-prompt =
    .message = ئەو ڕستانەی پێداچوونەوەت بۆ کردوون نەنێردراون، دڵنیایت؟
sc-review-form-usage = بۆ لای ڕاست ڕایبکێشە بۆ پەسەندکردنی ڕستەکە. بۆ لای چەپ ڕایبکێشە بۆ ڕەتکردنەوەی. بۆ سەرەوە ڕایبکێشە بۆ تێپەڕاندنی. <strong>لەبیرت نەچێت پێداچوونەوەکەت بنێریت!</strong>
# Variables:
#   $sentenceSource (Number) - Associated source the user filled out when uploading the sentence
sc-review-form-source = سەرچاوە: { $sentenceSource }
sc-review-form-button-reject = ڕەتکردنەوە
sc-review-form-button-skip = تێپەڕاندن
sc-review-form-button-approve = پەسەندکردن
# Keyboard shortcut to use to approve a sentence (sc-review-form-button-approve)
sc-review-form-button-approve-shortcut = Y
# Keyboard shortcut to use to reject a sentence (sc-review-form-button-reject)
sc-review-form-button-reject-shortcut = N
# Keyboard shortcut to use to skip a sentence (sc-review-form-button-skip)
sc-review-form-button-skip-shortcut = S
sc-review-form-keyboard-usage-custom = هەروەها دەتوانیت کلیلە خێراکان بەکاربهێنیت: { sc-review-form-button-approve-shortcut } بۆ پەسەندکردن، { sc-review-form-button-reject-shortcut } بۆ ڕەتکردنەوە، { sc-review-form-button-skip-shortcut } بۆ تێپەڕاندن
sc-review-form-button-submit =
    .submitText = پێداچوونەوە تەواو بکە
# Variables:
#   $sentences (Number) - Number of sentences the user has reviewed in this session
sc-review-form-reviewed-message =
    { $sentences ->
        [0] هیچ ڕستەیەک پێداچوونەوەی بۆ نەکراوە
        [one] 1 ڕستە پێداچوونەوەی بۆ کراوە. سوپاس!
       *[other] { $sentences } ڕستە پێداچوونەوەی بۆ کرا. سوپاس!
    }
sc-review-form-review-failure = ناتوانرێت پێداچوونەوەکە پاشەکەوت بکرێت. تکایە دواتر هەوڵ بدەرەوە.
sc-review-link = پێداچوونەوە

## REVIEW CRITERIA

sc-criteria-modal = ⓘ پێوەری پێداچوونەوە
sc-criteria-title = پێوەری پێداچوونەوە
sc-criteria-make-sure = دڵنیابە کە ڕستەکان لەگەڵ ئەم پێوەرانەدا دەگونجیت:
sc-criteria-item-1 = دەبێت ڕستەکە بە شێوەیەکی ڕاست نووسرابێت.
sc-criteria-item-2 = دەبێت ڕستەکە بەشێوەیەکی ڕێزمانی ڕاست نووسرابێت.
sc-criteria-item-3 = دەبێت ڕستەکە بوترێت.
sc-criteria-item-4 = ئەگەر ڕستەکە لەگەڵ پێوەرەکاندا گونجا، کرتە بکە لە دوگمەی &quot; پەسەندکردن&quot; لە لای ڕاستەوە.
sc-criteria-item-6 = ئەگەر ڕستەت لێ بڕا بۆ پێداچوونەوە، تکایە یارمەتیمان بدە ڕستەی زیاتر کۆبکەینەوە!
