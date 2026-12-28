## Error pages

banner-error-slow-1 = Common Voice қазір баяу жұмыс істеп тұр. Жобаға қызығушылық танытқаныңызға рақмет.
banner-error-slow-2 = Сайтқа көп адам кіріп жатыр. Қазір мәселенің себебін анықтап жатырмыз.
banner-error-slow-link = Қызмет күйі
error-something-went-wrong = Бірдеңе дұрыс болмады
error-clip-upload = Бұл жазбаны жүктеу бірнеше рет сәтсіз аяқталды. Қайта байқап көргіңіз келе ме?
error-clip-upload-server = Сервер бұл жазбаны бірнеше рет қабылдамады. Бетті жаңартыңыз немесе кейінірек қайталап көріңіз.
error-clip-upload-too-large = Жазба файлы жүктеп жіберуге тым үлкен. Қысқарақ жазба жасап көріңіз.
error-clip-upload-server-error = Жазбаңызды өңдеу кезінде сервер қатесі шықты. Бетті жаңартыңыз немесе кейінірек қайталап көріңіз.
error-title-404 = Бет табылмады
error-content-404 = <homepageLink>Басты бет</homepageLink> көмектесуі мүмкін. Сұрақ қою үшін <matrixLink>Matrix желісіндегі қауымдастық чатына</matrixLink> қосылыңыз. Сайттағы мәселелерді <githubLink>GitHub</githubLink> арқылы қадағалаңыз немесе <discourseLink>Discourse форумымызға</discourseLink> кіріңіз.
error-title-429-no-time = Әрекеттерді тым жылдам орындап жатырсыз. Сәл күтіп, қайталап көріңіз.
error-title-429-with-time =
    { $retryAfter ->
        [one] Әрекеттерді тым жылдам орындап жатырсыз. { $retryAfter } секундтан кейін қайталап көріңіз.
       *[other] Әрекеттерді тым жылдам орындап жатырсыз. { $retryAfter } секундтан кейін қайталап көріңіз.
    }
error-title-500 = Бірдеңе дұрыс болмады
error-content-500 = Күтпеген қате шықты. Кейінірек қайталап көріңіз. Көмек алу үшін <matrixLink>Matrix желісіндегі қауымдастық чатына</matrixLink> қосылыңыз, сайттағы мәселелерді <githubLink>GitHub</githubLink> арқылы қадағалаңыз немесе <discourseLink>Discourse форумымызға</discourseLink> кіріңіз.
error-title-502 = Байланыс үзілді
error-content-502 = Қазір серверлерімізбен тұрақты байланыс орнату мүмкін емес. Кейінірек қайталап көріңіз. Көмек алу үшін <matrixLink>Matrix желісіндегі қауымдастық чатына</matrixLink> қосылыңыз, сайттағы мәселелерді <githubLink>GitHub</githubLink> арқылы қадағалаңыз немесе <discourseLink>Discourse форумымызға</discourseLink> кіріңіз.
error-title-503 = Сайт жұмысында күтпеген үзіліс болды
error-content-503 = Сайттың жұмысын мүмкіндігінше тез қалпына келтіреміз. Соңғы жаңалықтарды білу үшін <matrixLink>Matrix желісіндегі қауымдастық чатына</matrixLink> қосылыңыз. Сайттағы мәселелер туралы хабарлау және олардың шешілуін қадағалау үшін <githubLink>GitHub</githubLink> немесе <discourseLink>Discourse форумымызға</discourseLink> кіріңіз.
error-title-504 = Сұраудың күту уақыты аяқталды
error-content-504 = Сұрауды орындау тым ұзаққа созылды. Бұл әдетте уақытша жағдай. Қайталап көріңіз. Көмек алу үшін <matrixLink>Matrix желісіндегі қауымдастық чатына</matrixLink> қосылыңыз, сайттағы мәселелерді <githubLink>GitHub</githubLink> арқылы қадағалаңыз немесе <discourseLink>Discourse форумымызға</discourseLink> кіріңіз.
error-code = Қате { $code }
# Warning message shown when none of the clips could be uploaded
error-duplicate-clips-all =
    { $total ->
        [one] Жазбаңыз бұрын жүктелгендіктен, оны қайта жүктей алмадық. Келесі топқа өтейік!
       *[other] { $total } жазбаңыз бұрын жүктелгендіктен, оларды қайта жүктей алмадық. Келесі топқа өтейік!
    }
# Warning message shown when only some of the clips could be uploaded (uploaded count will be <5)
error-duplicate-clips-some = Жазбаларыңыздың { $uploaded } данасы жүктелді. Қалғандары бұрын жүктелген. Келесі топқа өтейік!
