import UIKit
import Capacitor

// Apps built with the current iOS SDK must use the UIScene life cycle
// ("UIScene life cycle is required for apps built with this SDK"), otherwise
// they fail to launch (black screen). UIKit creates the window and loads
// Main.storyboard (Capacitor's bridge view controller) from the scene
// configuration in Info.plist; this delegate only forwards opened URLs and
// universal links to Capacitor, which the AppDelegate used to receive.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard scene is UIWindowScene else { return }

        // App launched by opening a URL (e.g. com.streamrotate.app://...).
        if let urlContext = connectionOptions.urlContexts.first {
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: urlContext.url, options: [:])
        }
        // App launched from a universal link / user activity.
        if let activity = connectionOptions.userActivities.first {
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: activity, restorationHandler: { _ in })
        }
    }

    // URL opened while the app is running.
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: context.url, options: [:])
        }
    }

    // Universal link / user activity while the app is running.
    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: userActivity, restorationHandler: { _ in })
    }
}
