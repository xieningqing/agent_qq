import nonebot
from nonebot.adapters.onebot.v11 import Adapter


def build_driver():
    nonebot.init(driver="~fastapi", host="0.0.0.0", port=8080, log_level="INFO")
    driver = nonebot.get_driver()
    driver.register_adapter(Adapter)
    if nonebot.load_plugin("nonebot_bridge") is None:
        raise RuntimeError("NoneBot bridge plugin could not be loaded")
    return driver


if __name__ == "__main__":
    build_driver()
    nonebot.run()
