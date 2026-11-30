"""文化馆插播通知试播页 —— Flask 入口。

实时排程与音频全部在浏览器端完成（Web Audio + 音频时钟），
服务端只负责托管静态页面，便于在值班台机器上以容器方式运行。
"""
from flask import Flask, jsonify, render_template

app = Flask(__name__)


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/healthz")
def healthz():
    return jsonify(status="ok")


if __name__ == "__main__":
    # 本地开发直跑：python app.py
    app.run(host="0.0.0.0", port=8000, debug=False)
