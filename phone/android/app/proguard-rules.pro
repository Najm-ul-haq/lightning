# Custom ProGuard rules for Lightning

-keep class com.lightning.phone.** { *; }
-keep class okhttp3.** { *; }
-keep class okio.** { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
