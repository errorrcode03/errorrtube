# The page calls this bridge through addJavascriptInterface.
-keepattributes JavascriptInterface
-keepclassmembers class com.errorrtube.app.MainActivity$VideoPlaybackBridge {
    @android.webkit.JavascriptInterface <methods>;
}
