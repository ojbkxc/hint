//! 激活端到端测试（跨语言）：客户端 → 真实激活服务。
//!
//! 手动运行：
//! ```text
//! HINT_ACTIVATE_BASE_URL=http://127.0.0.1:8787/hint \
//! HINT_E2E_CODE=<服务端 admin 生成的激活码> \
//! cargo test -p hint-core --test license_e2e -- --ignored --nocapture
//! ```
//!
//! 服务端在 server/activation/，本地起服后用 admin CLI 造码。
//! `LicenseManager::new` 自己读 `HINT_ACTIVATE_BASE_URL`，这里不再重复传地址。

use hint_core::license::LicenseManager;

#[tokio::test]
#[ignore = "需要真实激活服务与 HINT_E2E_CODE，见文件头注释"]
async fn activate_then_verify_roundtrip() {
    let code = std::env::var("HINT_E2E_CODE").expect("缺少 HINT_E2E_CODE 环境变量");
    let base = std::env::var("HINT_ACTIVATE_BASE_URL")
        .expect("缺少 HINT_ACTIVATE_BASE_URL 环境变量（指向 server/activation 起的服务）");
    assert!(!base.trim().is_empty(), "HINT_ACTIVATE_BASE_URL 不能为空");

    let dir = tempfile::tempdir().expect("临时目录");
    let manager = LicenseManager::new(dir.path());

    let before = manager.status();
    assert_eq!(
        before.state, "unactivated",
        "全新目录应为未激活：{}",
        before.message
    );
    assert!(!manager.is_usable());

    let activated = manager
        .activate(&code)
        .await
        .expect("用 E2E 激活码激活失败");
    println!(
        "激活成功：state={} source={} days_left={} expire_at={} message={}",
        activated.state,
        activated.source,
        activated.days_left,
        activated.expire_at,
        activated.message
    );
    assert!(manager.is_usable(), "激活后应可用：{}", activated.message);
    assert_eq!(activated.state, "active");
    assert!(activated.days_left > 0, "剩余天数应大于 0");
    assert_eq!(activated.device_id, before.device_id);
    assert_eq!(activated.device_id_display, before.device_id_display);
    assert!(activated.last_online_ok_at > 0);

    let verified = manager.verify_now().await.expect("联网校验失败");
    println!(
        "校验成功：state={} days_left={} message={}",
        verified.state, verified.days_left, verified.message
    );
    assert_eq!(verified.state, "active", "{}", verified.message);
    assert!(manager.is_usable());

    // 重启场景：重新构造后凭证仍在且可用（验签走本地公钥）。
    let reloaded = LicenseManager::new(dir.path());
    assert_eq!(reloaded.status().state, "active");
    assert!(reloaded.is_usable());

    // 重装恢复：全新数据目录（模拟换机/重装）→ restore 按设备码取回凭证。
    let fresh_dir = tempfile::tempdir().expect("临时目录");
    let fresh = LicenseManager::new(fresh_dir.path());
    assert_eq!(fresh.status().state, "unactivated");
    let restored = fresh.restore().await.expect("重装恢复失败");
    println!(
        "恢复成功：state={} days_left={} message={}",
        restored.state, restored.days_left, restored.message
    );
    assert_eq!(restored.state, "active", "{}", restored.message);
    assert!(fresh.is_usable());
    assert_eq!(restored.device_id, before.device_id);
    assert!(restored.last_online_ok_at > 0);
}
