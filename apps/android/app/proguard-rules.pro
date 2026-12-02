# Методы моста вызываются из JavaScript по имени — не переименовывать.
-keepclassmembers class surf.redline.chat.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
