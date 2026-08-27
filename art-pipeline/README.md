# Dream Path RPG Sprite Pipeline

Pipeline local para produzir, registrar e validar sprites 2D em pixel art.

## Estrutura

- `catalog/monsters.json`: catalogo versionado de monstros.
- `references/style-lock/`: referencias visuais aprovadas ou recebidas.
- `references/style-library/`: referencias auxiliares de estilo, paleta e escala.
- `sources/monsters/`: fontes mestre por entidade.
- `previews/`: contact sheets, previews ampliados, GIFs e relatorios.
- `exports/`: arquivos prontos para runtime depois de aprovados.
- `tools/validate_sprite_asset.py`: validacao tecnica de PNGs/spritesheets.

## Fluxo

1. Registrar conceito visual.
2. Aprovar conceito.
3. Criar `idle`.
4. Aprovar `idle` como referencia canonica.
5. Criar `run`, `attack`, `hit` e `death` usando o `idle` aprovado.
6. Gerar previews e relatorio de validacao.
7. Exportar apenas assets aprovados para runtime.

## Validacao

Exemplo para um frame mestre 256x256:

```powershell
python art-pipeline/tools/validate_sprite_asset.py `
  --input art-pipeline/sources/monsters/goblins/goblin-assassin/idle-v1.png `
  --entity goblin-assassin `
  --state idle `
  --frame-size 256x256 `
  --expected-feet-y 236 `
  --output-dir art-pipeline/previews
```

