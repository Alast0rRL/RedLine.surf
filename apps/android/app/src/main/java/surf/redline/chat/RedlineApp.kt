package surf.redline.chat

import android.app.Application

class RedlineApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Notifier.createChannels(this)
        WakeWatch.sync(this)
    }
}
