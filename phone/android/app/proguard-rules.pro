# Custom ProGuard rules for Plexo Phone

-keep class com.plexo.phone.** { *; }
-keep class okhttp3.** { *; }
-keep class okio.** { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
