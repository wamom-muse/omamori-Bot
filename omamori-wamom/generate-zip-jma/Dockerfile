FROM python:3.11-slim

WORKDIR /app

# コンテナ内に成果物用のフォルダを作成
RUN mkdir dist

# 同じフォルダ内にある main.py をコピー
COPY main.py .

CMD ["python", "main.py"]
