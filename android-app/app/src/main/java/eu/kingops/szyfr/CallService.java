package eu.kingops.szyfr;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * Serwis pierwszoplanowy rozmowy. Trzyma proces żywy podczas połączenia
 * (dźwięk działa w tle) i jest wymagany przez Androida do przechwytu ekranu.
 */
public class CallService extends Service {
    private static final String CHANNEL = "szyfr_call";
    private static final int NOTIF_ID = 42;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        boolean withScreen = intent != null && intent.getBooleanExtra("screen", false);
        startForegroundCompat(withScreen);
        return START_STICKY;
    }

    private void startForegroundCompat(boolean withScreen) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Połączenia", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder b = (Build.VERSION.SDK_INT >= 26)
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        Notification n = b
                .setContentTitle("Szyfr — rozmowa trwa")
                .setContentText("Dotknij, aby wrócić do rozmowy")
                .setSmallIcon(android.R.drawable.ic_menu_call)
                .setOngoing(true)
                .setContentIntent(pi)
                .build();
        if (Build.VERSION.SDK_INT >= 29) {
            int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            if (withScreen && Build.VERSION.SDK_INT >= 30) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
            try { startForeground(NOTIF_ID, n, type); }
            catch (Exception e) { startForeground(NOTIF_ID, n); }
        } else {
            startForeground(NOTIF_ID, n);
        }
    }

    public static void start(Context ctx, boolean withScreen) {
        Intent i = new Intent(ctx, CallService.class).putExtra("screen", withScreen);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
    }

    public static void stop(Context ctx) {
        ctx.stopService(new Intent(ctx, CallService.class));
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
